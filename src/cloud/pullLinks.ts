import { hash } from "./firebase.ts";
import { active } from "./automation.ts";
import type { Pull, State } from "./tracking.ts";

// Keep the original single-PR slot as the primary for Local and analysis.
// Only completed or inactive work can move into a secondary slot.
export type Linked = Pick<
  State,
  | "baseline"
  | "branch"
  | "reports"
  | "mappingJob"
  | "mappingResult"
  | "job"
  | "notice"
> & { pull: Pull };

export function links(state: State): Linked[] {
  const {
    pull,
    baseline,
    branch,
    reports,
    mappingJob,
    mappingResult,
    job,
    notice,
  } = state;
  return [
    ...(pull
      ? [
          {
            pull,
            baseline,
            branch,
            reports,
            mappingJob,
            mappingResult,
            job,
            notice,
          },
        ]
      : []),
    ...(state.others ?? []),
  ];
}

export function choose(state: State, next: Linked[], removed?: number) {
  if (
    state.pull?.number !== next[0]?.pull.number &&
    (active(state.job) || active(state.mappingJob))
  )
    throw Error("Cancel the active analysis first.");
  const [primary, ...others] = next;
  if (removed) ignore(state, removed);
  if (primary) {
    state.dismissed = state.dismissed?.filter((n) => n !== primary.pull.number);
    state.candidates = state.candidates?.filter(
      (p) => p.number !== primary.pull.number,
    );
  }
  state.pull = primary?.pull;
  state.error = primary?.pull.refreshError;
  state.baseline = primary?.baseline;
  state.branch = primary?.branch;
  state.reports = primary?.reports;
  state.mappingJob = primary?.mappingJob;
  state.mappingResult = primary?.mappingResult;
  state.job = primary?.job;
  state.notice = primary?.notice;
  state.others = others;
  state.disabled = false;
}

export function ignore(state: State, number: number) {
  state.dismissed = [...new Set([...(state.dismissed ?? []), number])];
  state.candidates = state.candidates?.filter((p) => p.number !== number);
}

export function keys(text: string) {
  return new Set(
    Array.from(
      text.matchAll(/(?<![a-z0-9])([a-z][a-z0-9]{1,15}-[0-9]+)(?![a-z0-9])/gi),
      (m) => m[1]!.toUpperCase(),
    ),
  );
}

export function matchTask(title: string, pull: Pull, original?: string) {
  const wanted = keys(title);
  const inTitle = keys(pull.title),
    inBranch = keys(pull.headRefName);
  for (const key of wanted) {
    if (inTitle.has(key)) return { reason: key + " in title" };
    if ((!inTitle.size || wanted.size > 1) && inBranch.has(key))
      return { reason: key + " in branch" };
  }
  if (wanted.size && (inTitle.size || inBranch.size))
    return {
      conflict:
        wanted.size > 1
          ? "Task outside diagram topics"
          : "Task differs from " + [...wanted].join(", "),
    };
  if (
    !wanted.size &&
    original &&
    original === pull.headRefName &&
    !/^(main|master|trunk|develop|development|release)$/i.test(original)
  )
    return { reason: "Original branch only" };
  return {};
}

export function suggestions(state: State, title: string, recent: Pull[]) {
  const skip = new Set([
    ...(state.dismissed ?? []),
    ...links(state).map((l) => l.pull.number),
  ]);
  return recent.filter(
    (p) =>
      !p.isCrossRepository &&
      p.state !== "CLOSED" &&
      !skip.has(p.number) &&
      matchTask(title, p, state.original).reason,
  );
}

// Bind the button to this exact list, including its order when the first PR
// would become primary. Only a refreshed local discovery can supply the PRs.
export function suggestionBatch(state: State, title: string) {
  if (!state.repo || !state.task || state.discoveryError) return;
  const add = suggestions(state, title, state.candidates ?? []);
  if (add.length < 2 || new Set(add.map((p) => p.number)).size !== add.length)
    return;
  const token = hash(
    JSON.stringify([
      "linkAll",
      state.repo,
      state.task,
      links(state).map((l) => l.pull.number),
      add,
    ]),
  );
  return { token, add };
}

export function linkAll(
  state: State,
  title: string,
  token: string,
  version: number,
) {
  const batch = suggestionBatch(state, title);
  if (!batch || batch.token !== token || state.task?.revision !== version)
    throw Error("Suggestion expired. Refresh PRs and check the updated list.");
  choose(state, [
    ...links(state),
    ...batch.add.map((pull) => ({ pull, baseline: version })),
  ]);
  state.candidates = [];
}

// Only offer a correction when the owner can identify one specific task.
// A branch-only hint without a diagram task key is never enough.
export function correction(state: State) {
  const task = state.task;
  if (
    !task ||
    task.topics?.length ||
    task.keys.length !== 1 ||
    state.discoveryError ||
    !state.repo
  )
    return;
  const title = task.keys[0]!;
  const current = links(state);
  if (current.some(({ pull }) => pull.refreshError)) return;
  const remove = current
    .filter(({ pull }) => matchTask(title, pull).conflict)
    .map(({ pull }) => pull.number);
  if (!remove.length) return;
  const rank = (a: Pull, b: Pull) =>
    Number(keys(b.title).has(title)) - Number(keys(a.title).has(title)) ||
    a.number - b.number;
  const add = suggestions(state, title, state.candidates ?? []).sort(rank);
  if (!add.length) return;
  const matches = current
    .map((l) => l.pull)
    .filter((p) => matchTask(title, p).reason);
  const primary =
    state.pull && matches[0]?.number === state.pull.number
      ? state.pull.number
      : [...matches, ...add].sort(rank)[0]!.number;
  const token = hash(
    JSON.stringify([state.repo, task, current.map((l) => l.pull), add]),
  );
  return { task: title, remove, add: add.map((p) => p.number), primary, token };
}

export function applyCorrection(state: State, token: string, version: number) {
  const plan = correction(state);
  if (!plan || plan.token !== token || state.task?.revision !== version)
    throw Error("Suggestion expired. Refresh PRs and check the updated list.");
  const next = [
    ...links(state).filter(({ pull }) => !plan.remove.includes(pull.number)),
    ...plan.add.map((number) => ({
      pull: state.candidates!.find((p) => p.number === number)!,
      baseline: version,
    })),
  ];
  const primary = next.find((entry) => entry.pull.number === plan.primary)!;
  choose(state, [primary, ...next.filter((entry) => entry !== primary)]);
  for (const number of plan.remove) ignore(state, number);
  state.candidates = state.candidates?.filter(
    (p) => !plan.add.includes(p.number),
  );
}
