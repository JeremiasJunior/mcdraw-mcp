import {
  applyCorrection,
  linkAll,
  suggestionBatch,
  correction,
  choose,
  ignore,
  keys,
  links,
  matchTask,
  suggestions,
  type Linked,
} from "./pullLinks.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdir,
  readFile,
  rename,
  writeFile,
  lstat,
  realpath,
} from "node:fs/promises";
import { join, basename } from "node:path";
import { randomUUID } from "node:crypto";
import lockfile from "proper-lockfile";
import { diagramTopics, stacks } from "./stacks.ts";
import {
  estimateGroup,
  groupJob,
  groupMatches,
  publishGroup,
  type Group,
  type Estimate,
} from "./mappingGroup.ts";
import { mappingRequest } from "./mappingSchema.ts";
import {
  quoteMapping,
  type MappingResult,
  type MappingJob,
  type MappingUpdate,
} from "./mapping.ts";
import { z } from "zod";
import { hash, type Device } from "./firebase.ts";
import { readSnapshot } from "./snapshot.ts";
import {
  active,
  controls,
  preferences,
  defaults,
  advance,
  updateJob,
  type Automation,
  type Update,
} from "./automation.ts";
import { findItem, listItems } from "../plan/relevance.ts";
import type { PublishedPlanScene } from "../protocol.ts";

const run = promisify(execFile);
export async function command(
  cwd: string,
  bin: "git" | "gh",
  args: string[],
  raw = false,
) {
  const env = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GH_PROMPT_DISABLED: "1",
    GH_HOST: "github.com",
  };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GH_REPO",
  ])
    Reflect.deleteProperty(env, key);
  const { stdout } = await run(bin, args, {
    cwd,
    env,
    timeout: 10000,
    maxBuffer: 8 * 1024 * 1024,
    encoding: "utf8",
  });
  return raw ? stdout : stdout.trimEnd();
}
export type Run = typeof command;
const sha = z.string().regex(/^[a-f0-9]{40,64}$/);
const prSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  headRefName: z.string(),
  headRefOid: sha,
  baseRefName: z.string().optional(),
  baseRefOid: sha,
  isCrossRepository: z.boolean(),
});
export type Pull = z.infer<typeof prSchema> & { refreshError?: string };
const fields = Object.keys(prSchema.shape).join(",");
export function repository(remote: string) {
  return remote.match(
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9_-]+\/[a-z0-9_.-]+?)(?:\.git)?\/?$/i,
  )?.[1];
}
export function parseLink(input: string, repo: string) {
  const hit = input
    .trim()
    .match(
      /^(?:https:\/\/github\.com\/([a-z0-9_-]+\/[a-z0-9_.-]+)\/pull\/|#?)([1-9]\d{0,9})\/?$/i,
    );
  if (!hit || (hit[1] && hit[1].toLowerCase() !== repo.toLowerCase()))
    throw new Error("Use a pull request from " + repo + ".");
  return hit[2]!;
}
const revision = z.number().int().positive();
export const linkSchema = z
  .object({
    pr: z.string().max(320),
    baseline: revision.optional(),
    branch: z.string().max(255).optional(),
  })
  .strict();
export const linkActions = {
  link: linkSchema.optional(),
  unlink: z.boolean().optional(),
  primary: revision.optional(),
  remove: revision.optional(),
  dismiss: revision.optional(),
};
export const trackSchema = z
  .object({
    action: z.literal("implementation"),
    version: revision.optional(),
    refresh: z.boolean().optional(),
    ...linkActions,
    linkAll: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    correct: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    control: controls.optional(),
    mapping: mappingRequest.optional(),
  })
  .strict();
export const finding = z
  .object({
    item: z
      .string()
      .min(1)
      .max(128)
      .describe(
        "Existing item or relation ID. For additions use the closest existing item.",
      ),
    status: z.enum([
      "implemented",
      "changed",
      "partial",
      "added",
      "unverified",
    ]),
    observedTarget: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe(
        "For changed journey returns, ID of the observed destination screen. Use the same screen ID when the user stays there.",
      ),
    observed: z.string().min(1).max(1200),
    evidence: z.array(z.string().max(320)).max(8),
  })
  .strict();
export const analysisSchema = z.object({
  layer: z.enum(["pr", "local"]),
  fingerprint: sha,
  findings: z.array(finding).max(300),
});
export type Report = z.infer<typeof analysisSchema> & {
  head?: string;
  recorded?: number;
  total?: number;
  covered?: number;
  batches?: Record<string, string>;
};
export type State = Automation & {
  repo?: string;
  original?: string;
  baseline?: number;
  branch?: string;
  pull?: Pull;
  disabled?: boolean;
  checked?: number;
  retryAt?: number;
  failures?: number;
  others?: Linked[];
  dismissed?: number[];
  discoveryError?: string;
  task?: { revision: number; keys: string[]; topics?: string[] };
  group?: Group;
  mappingEpoch?: string;
  candidates?: Pull[];
  error?: string;
  reports?: Record<string, Report>;
  mappingJob?: MappingJob;
  mappingResult?: MappingResult;
};
export type TrackingInput = z.infer<typeof trackSchema> & {
  mapUpdate?: MappingUpdate & { results?: MappingResult[] };
  analysis?: Report;
  update?: Update;
};
export async function sameRepository(a: string, b: string) {
  if (a === b) return true;
  const common = async (root: string) =>
    realpath(
      await command(root, "git", [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]),
    );
  return (await common(a)) === (await common(b));
}
export async function worktreesFor(root: string, exec: Run = command) {
  const git = (...args: string[]) => exec(root, "git", args);
  const rows = (await git("worktree", "list", "--porcelain", "-z")).split(
    "\0\0",
  );
  const worktrees = rows.flatMap((row) => {
    const parts = row.split("\0"),
      path = parts[0]?.slice(9),
      ref = parts.find((x) => x.startsWith("branch refs/heads/"))?.slice(18);
    return path && ref && !parts.some((x) => x.startsWith("prunable"))
      ? [{ ref, path }]
      : [];
  });
  return worktrees;
}
async function localState(
  root: string,
  branch: string,
  pr: Pull | undefined,
  exec: Run,
) {
  const git = (...args: string[]) => exec(root, "git", args);
  const worktrees = await worktreesFor(root, exec);
  const branches = (
    await git("for-each-ref", "--format=%(refname:short)", "refs/heads")
  )
    .split("\n")
    .filter(Boolean);
  const options = worktrees.map((w) => ({
    branch: w.ref,
    label: basename(w.path),
  }));
  const selected = worktrees.find((w) => w.ref === branch);
  const info = {
    branch,
    options,
    branches,
    worktree: selected ? basename(selected.path) : undefined,
  };
  if (!branch || !branches.includes(branch))
    return { ...info, missing: true as const };
  const head = sha.parse(
    await git("rev-parse", "--verify", "refs/heads/" + branch),
  );
  const counts = pr
    ? await git(
        "rev-list",
        "--left-right",
        "--count",
        pr.headRefOid + "..." + head,
      ).catch(() => "")
    : "";
  const [behind, ahead] = counts ? counts.split(/\s+/).map(Number) : [];
  const stats = { staged: 0, modified: 0, untracked: 0 };
  const fingerprints = [branch, head];
  if (selected) {
    const cwd = selected.path;
    if (!(await sameRepository(root, cwd)))
      throw new Error("Worktree no longer available.");
    const status = await exec(cwd, "git", [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
    ]);
    fingerprints.push(status);
    const parts = status.split("\0");
    for (let i = 0; i < parts.length; i++) {
      const row = parts[i];
      if (!row) continue;
      if (row.startsWith("??")) stats.untracked++;
      else {
        if (row[0] !== " ") stats.staged++;
        if (row[1] !== " ") stats.modified++;
      }
      if (row[0] === "R" || row[0] === "C") i++;
      if (row[1] !== " ") {
        const stat = await lstat(join(cwd, row.slice(3))).catch(
          () => undefined,
        );
        fingerprints.push(String(stat?.mtimeMs) + ":" + stat?.size);
      }
    }
    if (stats.staged)
      fingerprints.push(
        await exec(cwd, "git", [
          "diff",
          "--cached",
          "--raw",
          "--no-abbrev",
          "--no-ext-diff",
          "-z",
        ]),
      );
  }
  return {
    ...info,
    missing: false as const,
    head,
    ahead,
    behind,
    ...stats,
    treeHash: hash(JSON.stringify(fingerprints)),
  };
}
export const accountDir = (home: string, c: Device["credential"]) =>
  join(home, "tracking", hash(c.owner + "\0" + c.id));
export async function savePrivate(path: string, value: unknown) {
  const temp = path + "." + randomUUID();
  await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
  await rename(temp, path);
}
export async function readState<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
}
export function tracker(home: string, exec: Run = command) {
  return async function inspect(
    device: Device,
    id: string,
    scene: PublishedPlanScene,
    input: TrackingInput,
    latest: number,
  ) {
    const root = scene.root;
    const git = (...args: string[]) => exec(root, "git", args);
    const current = await git("symbolic-ref", "--short", "HEAD").catch(
      () => "",
    );
    if (
      !current &&
      !(await git("rev-parse", "--is-inside-work-tree").catch(() => ""))
    )
      return null;
    const dir = join(accountDir(home, device.credential), id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "status.json");
    const unlock = await lockfile.lock(path, {
      stale: 60000,
      realpath: false,
      retries: { retries: 12, minTimeout: 80, maxTimeout: 1200 },
    });
    try {
      // Sample the origin under the state lock so an earlier poll cannot
      // overwrite a newly linked PR with a stale repository identity.
      const repo = repository(
        await git("remote", "get-url", "origin").catch(() => ""),
      );
      const saved = await readFile(path, "utf8").catch((e) => {
        if (e.code !== "ENOENT") throw e;
        return "";
      });
      let state: State = saved
        ? JSON.parse(saved)
        : { original: current, repo };
      if (state.repo !== repo) state = { original: current, repo };
      const version = input.version ?? latest;
      if (version > latest) throw new Error("Unknown diagram version.");
      // The hosted title can change without touching the original checkout.
      // Cache only task keys, scoped to the owner's latest revision.
      if (
        repo &&
        (state.task?.revision !== latest || !state.task.topics) &&
        (!state.disabled || input.refresh || input.link || input.linkAll)
      ) {
        const { content } = await device.revision(id, latest);
        const { plan } = JSON.parse(content);
        const main = keys(z.string().parse(plan.title));
        const topics = [...keys(diagramTopics(plan))].filter(
          (k) => !main.has(k),
        );
        state.task = { revision: latest, keys: [...main], topics };
        state.candidates = [];
        state.retryAt = 0;
      }
      const taskTitle = state.task
        ? [...state.task.keys, ...(state.task.topics ?? [])].join(" ")
        : "";
      const previous = state.pull && { ...state.pull };
      const linked = links(state);
      const actions = [
        input.link,
        input.unlink,
        input.primary,
        input.remove,
        input.dismiss,
        input.correct,
        input.linkAll,
      ].filter(Boolean);
      if (actions.length > 1) throw Error("Choose one PR action.");
      if (
        (input.correct || input.linkAll) &&
        (input.mapping ||
          input.control ||
          version !== latest ||
          (input.correct && correction(state)?.token !== input.correct) ||
          (input.linkAll &&
            suggestionBatch(state, taskTitle)?.token !== input.linkAll))
      )
        throw Error(
          "Suggestion expired. Refresh PRs and check the updated list.",
        );
      if (input.dismiss) {
        if (!state.candidates?.some((p) => p.number === input.dismiss))
          throw Error("Suggestion expired.");
        ignore(state, input.dismiss);
      }
      const removed =
        input.remove ?? (input.unlink ? state.pull?.number : undefined);
      if (removed) {
        if (!linked.some((l) => l.pull.number === removed))
          throw Error("PR no longer linked.");
        choose(
          state,
          linked.filter((l) => l.pull.number !== removed),
          removed,
        );
      }
      if (input.primary) {
        const target = linked.find((l) => l.pull.number === input.primary);
        if (!target) throw Error("PR no longer linked.");
        choose(state, [target, ...linked.filter((l) => l !== target)]);
      }
      const control = input.control;
      const projectPath = join(
        accountDir(home, device.credential),
        "project-" + hash(repo?.toLowerCase() ?? root) + ".json",
      );
      if (
        (control?.kind === "settings" &&
          control.value &&
          control.value.mode !== "manual") ||
        (control?.kind === "start" && control.automatic)
      )
        throw new Error("Automatic analysis is no longer available.");
      if (control?.kind === "settings") {
        if (control.scope === "inherit") delete state.settings;
        else {
          const value = preferences.parse(control.value);
          if (control.scope === "project") {
            await savePrivate(projectPath, value);
            delete state.settings;
          } else state.settings = value;
        }
      }
      const link = input.link;
      if (link && !repo) throw new Error("No GitHub origin found.");
      if (link?.baseline && link.baseline > latest)
        throw new Error("Unknown baseline.");
      const now = Date.now();
      const gh = (...args: string[]) =>
        exec(root, "gh", [
          "pr",
          ...args,
          "--repo",
          "github.com/" + repo,
          "--json",
          fields,
        ]);
      async function readPull(number: number) {
        const pr = prSchema.parse(JSON.parse(await gh("view", String(number))));
        if (pr.number !== number) throw Error("Unexpected PR.");
        return pr;
      }
      if (repo && link) {
        const number = Number(parseLink(link.pr, repo));
        const pull = await readPull(number).catch(() => {
          throw new Error(
            "Cannot read this PR. Check gh access and the PR number.",
          );
        });
        const existing = linked.find((l) => l.pull.number === number);
        choose(state, [
          {
            ...existing,
            pull,
            baseline: link.baseline ?? existing?.baseline ?? version,
            branch:
              link.branch === undefined
                ? existing?.branch
                : link.branch || undefined,
          },
          ...linked.filter((l) => l !== existing),
        ]);
        state.checked = now;
        state.retryAt = now + 120000;
        state.failures = 0;
        delete state.error;
      } else if (
        repo &&
        (input.correct ||
          input.linkAll ||
          input.refresh ||
          (!state.disabled && now >= (state.retryAt ?? 0)))
      ) {
        // Filter locally. Never send the private diagram title or its task key to search.
        const recent = await gh("list", "--state", "all", "--limit", "100")
          .then((raw) => z.array(prSchema).parse(JSON.parse(raw)))
          .catch(() => undefined);
        if (recent) {
          state.candidates = suggestions(state, taskTitle, recent);
          delete state.discoveryError;
        } else state.discoveryError = "Could not refresh suggestions.";
        const currentLinks = links(state);

        await Promise.all(
          currentLinks.map(async (entry) => {
            try {
              const updated =
                recent?.find((p) => p.number === entry.pull.number) ??
                (await readPull(entry.pull.number));
              Object.assign(entry.pull, updated);
              delete entry.pull.refreshError;
            } catch {
              entry.pull.refreshError =
                "Cannot refresh PR #" +
                entry.pull.number +
                ". Check GitHub access.";
            }
          }),
        );
        // Validate again after GitHub refresh. No new links are saved on failure.
        if (input.correct) applyCorrection(state, input.correct, version);
        if (input.linkAll) linkAll(state, taskTitle, input.linkAll, version);
        state.checked = now;
        state.error =
          state.pull?.refreshError ??
          (!state.pull ? state.discoveryError : undefined);
        if (state.error) {
          state.failures = (state.failures ?? 0) + 1;
          state.retryAt =
            now + Math.min(1800000, 120000 * 2 ** Math.min(state.failures, 4));
        } else {
          state.retryAt = now + 120000;
          state.failures = 0;
          delete state.error;
        }
      }
      const pull = state.pull;
      const branch =
        state.branch ??
        (pull ? (pull.isCrossRepository ? "" : pull.headRefName) : current);
      const local = await localState(root, branch, pull, exec);
      if (link?.branch && local.missing)
        throw new Error("Select a branch from this repository.");
      const base = (
        v: number,
        source: Pick<State, "baseline" | "pull"> = state,
      ) => [
        id,
        repo,
        v,
        source.baseline,
        source.pull?.number,
        source.pull?.baseRefOid,
        source.pull?.headRefOid,
      ];
      const fingerprints = {
        pr: pull ? hash(JSON.stringify(base(version))) : undefined,
        local: local.missing
          ? undefined
          : hash(JSON.stringify([...base(version), local.treeHash])),
      };
      const map = input.mapping;
      let estimate: Estimate | undefined;
      const entries = links(state);
      const fp = (entry: Linked) => hash(JSON.stringify(base(latest, entry)));
      const group = state.group;
      const matches = group && groupMatches(group, entries, fp);
      if (group && active(group.job) && !matches)
        group.job.status = "cancelled";
      const task = state.mappingJob;
      if (
        task &&
        active(task) &&
        task.fingerprint !== hash(JSON.stringify(base(latest)))
      )
        task.status = "cancelled";
      if (map?.kind === "cancel") {
        if (group && group.job.id === map.job && active(group.job))
          group.job.status = "cancelled";
        if (task?.id === map.job && active(task)) task.status = "cancelled";
      } else if (map) {
        if (
          !repo ||
          !pull ||
          (!map.prs && state.error) ||
          !fingerprints.pr ||
          version !== latest
        )
          throw Error("Refresh GitHub and open the latest diagram.");
        const plan = readSnapshot(
          (await device.revision(id, latest)).content,
        ).plan;
        if (map.prs) {
          const selection = await estimateGroup(
            map.prs,
            entries,
            fp,
            async (entry, fingerprint) =>
              (
                await quoteMapping(
                  root,
                  repo,
                  entry.pull,
                  plan,
                  map.strategy,
                  map.provider,
                  fingerprint,
                  exec,
                )
              ).estimate,
          );
          estimate = selection.estimate;
          const fingerprint = estimate.quote;
          // A lost response can cause another bridge to replay start. Bind each
          // consent to one attempt, even after a failure, cancellation or unlink.
          const repeat =
            group &&
            matches &&
            group.job.fingerprint === fingerprint &&
            (active(group.job) || group.job.status === "complete");
          state.mappingEpoch ??= randomUUID();
          estimate.quote = repeat
            ? group.job.quote
            : hash(JSON.stringify([fingerprint, state.mappingEpoch]));
          if (map.kind === "start") {
            if (map.quote !== estimate.quote)
              throw Error(
                "Estimate expired. Check the selected PRs before starting.",
              );
            if (
              active(task) ||
              (active(group?.job) && group?.job.quote !== map.quote)
            )
              throw Error("Cancel the active analysis first.");
            if (!repeat) {
              state.group = {
                job: groupJob(estimate, fingerprint, version, now),
                targets: selection.targets,
              };
              state.mappingEpoch = randomUUID();
            }
          }
        } else {
          estimate = (
            await quoteMapping(
              root,
              repo,
              pull,
              plan,
              map.strategy,
              map.provider,
              fingerprints.pr,
              exec,
            )
          ).estimate;
          if (map.kind === "start") {
            if (map.quote !== estimate.quote)
              throw Error(
                "Estimate expired. Check the new PR before starting.",
              );
            if (
              active(group?.job) ||
              (active(task) && task?.quote !== map.quote)
            )
              throw Error("Cancel the active analysis first.");
            delete state.group;
            if (
              !active(task) &&
              !(task?.status === "complete" && task.quote === map.quote)
            ) {
              state.mappingJob = {
                id: randomUUID(),
                version,
                fingerprint: fingerprints.pr,
                agent: map.provider,
                strategy: map.strategy,
                quote: map.quote,
                reason: "manual",
                status: "queued",
                progress: 0,
                total: estimate.batches,
                due: now,
              };
            }
          }
        }
      }
      if (input.mapUpdate && group && group.job.id === input.mapUpdate.id) {
        const { results, result, ...update } = input.mapUpdate;
        if (
          !active(group.job) ||
          !matches ||
          group.job.version !== version ||
          result
        ) {
          if (JSON.stringify(state) !== saved) await savePrivate(path, state);
          throw Error("Analysis superseded.");
        }
        if (update.status === "complete") {
          publishGroup(group, results ?? [], entries);
          state.mappingResult = entries[0]?.mappingResult;
          state.mappingJob = entries[0]?.mappingJob;
        }
        updateJob({ job: group.job }, update, now);
      } else if (input.mapUpdate) {
        const { result, results: _results, ...update } = input.mapUpdate;
        if (
          !task ||
          task.id !== update.id ||
          !active(task) ||
          task.version !== latest ||
          task.fingerprint !== fingerprints.pr
        ) {
          if (JSON.stringify(state) !== saved) await savePrivate(path, state);
          throw Error("Analysis superseded.");
        }
        if (result) {
          if (
            state.error ||
            result.fingerprint !== task.fingerprint ||
            update.status !== "complete"
          )
            throw Error("PR changed. Refresh first.");
          state.mappingResult = result;
        }
        updateJob({ job: task }, update, now);
      }
      const inherited = await readState<unknown>(projectPath);
      // Existing installations may have automatic rules. Git refreshes must
      // never enqueue provider work, even on the first poll after an upgrade.
      const config = {
        ...(state.settings ??
          (inherited ? preferences.parse(inherited) : defaults)),
        mode: "manual" as const,
      };
      const reason = !pull
        ? undefined
        : previous?.number !== pull.number
          ? "linked"
          : pull.state === "MERGED" && previous.state !== "MERGED"
            ? "merged"
            : previous.headRefOid !== pull.headRefOid && pull.state !== "CLOSED"
              ? "push"
              : undefined;
      const requested =
        control?.kind === "start"
          ? version
          : reason
            ? latest
            : (state.job?.version ?? latest);
      const target = pull ? hash(JSON.stringify(base(requested))) : undefined;
      const known = state.reports?.[requested + "-pr"];
      advance(state, config, {
        version: requested,
        fingerprint: target,
        now,
        control,
        reason,
        notification: target + "-" + pull?.state,
        offline: !!state.error,
        complete:
          !!known &&
          known.fingerprint === target &&
          known.total !== undefined &&
          known.covered === known.total,
      });
      if (
        input.update &&
        (state.job?.id !== input.update.id ||
          state.job.status === "cancelled" ||
          state.job.status === "complete" ||
          state.job.status === "failed")
      ) {
        if (JSON.stringify(state) !== saved) await savePrivate(path, state);
        throw new Error("Analysis superseded.");
      }
      if (input.update) updateJob(state, input.update, now);
      const analysis = input.analysis;
      if (analysis) {
        if (
          fingerprints[analysis.layer] !== analysis.fingerprint ||
          (analysis.layer === "pr" && state.error)
        )
          throw new Error("Source changed. Refresh the comparison first.");
        const drawing = readSnapshot(
          (await device.revision(id, version)).content,
        );
        for (const entry of analysis.findings) {
          const anchor = findItem(drawing.plan, entry.item);
          if (!anchor) throw new Error("Unknown diagram item: " + entry.item);
          if (entry.observedTarget) {
            const view = anchor.view;
            const source =
              view.form === "journey" &&
              view.screens.find((s) => s.id === entry.item);
            if (
              entry.status !== "changed" ||
              view.form !== "journey" ||
              !source ||
              !source.returnsTo ||
              source.returnsTo === entry.observedTarget ||
              !view.screens.some((s) => s.id === entry.observedTarget)
            )
              throw new Error(
                "Use a different return destination in the same journey.",
              );
          }
          if (
            entry.status !== "unverified" &&
            !entry.evidence.some((e) => e.trim())
          )
            throw new Error("Provide evidence or use unverified.");
        }
        state.reports ??= {};
        state.reports[version + "-" + analysis.layer] = {
          ...analysis,
          head: analysis.layer === "pr" ? pull?.headRefOid : undefined,
          recorded: now,
          covered: new Set(analysis.findings.map((f) => f.item)).size,
          total: listItems(drawing.plan).length,
        };
        if (analysis.layer === "pr" && version === latest) delete state.notice;
      }
      // Discovery and Git reads can take long enough for a new task to be
      // published. Check the live owner and revision before writing any links.
      if (input.linkAll && (await device.verifyOwnership(id)) !== version)
        throw Error(
          "Suggestion expired. Refresh PRs and check the updated list.",
        );
      const json = JSON.stringify(state);
      if (json !== saved) await savePrivate(path, state);
      function report(layer: "pr" | "local") {
        const result = state.reports?.[version + "-" + layer];
        return result
          ? { ...result, stale: result.fingerprint !== fingerprints[layer] }
          : undefined;
      }
      return {
        repo,
        version,
        estimate,
        mappingJob: state.group?.job ?? state.mappingJob,
        groupCurrent:
          state.group && !!matches && state.group.job.status === "complete",
        stacks: stacks(entries.map((l) => l.pull)),
        mappingResult: state.mappingResult,
        settings: config,
        scope: state.settings ? "diagram" : inherited ? "project" : "default",
        job: state.job,
        notice: state.notice,
        override: state.branch,
        baseline: state.baseline,
        pull,
        local,
        checked: state.checked,
        error: state.error,
        linked: links(state).map(({ pull }) => ({
          ...pull,
          ...matchTask(taskTitle, pull, state.original),
        })),
        secondary: state.others?.map((entry) => {
          const fingerprint = hash(JSON.stringify(base(version, entry)));
          const report = entry.reports?.[version + "-pr"];
          return {
            pull: entry.pull,
            fingerprint,
            mappingResult: entry.mappingResult,
            prReport: report && {
              ...report,
              stale: report.fingerprint !== fingerprint,
            },
          };
        }),
        discoveryError: state.discoveryError,
        correction: version === latest ? correction(state) : undefined,
        linkAllToken:
          version === latest
            ? suggestionBatch(state, taskTitle)?.token
            : undefined,
        candidates: suggestions(state, taskTitle, state.candidates ?? []).map(
          (p) => ({
            ...p,
            ...matchTask(taskTitle, p, state.original),
          }),
        ),
        fingerprints,
        prReport: report("pr"),
        localReport: report("local"),
      };
    } finally {
      await unlock();
    }
  };
}
export type Tracking = NonNullable<
  Awaited<ReturnType<ReturnType<typeof tracker>>>
>;
export type Finding = z.infer<typeof finding>;
