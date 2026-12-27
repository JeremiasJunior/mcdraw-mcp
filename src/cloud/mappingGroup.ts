import { randomUUID } from "node:crypto";
import { hash } from "./firebase.ts";
import type { quoteMapping, MappingJob, MappingResult } from "./mapping.ts";
import type { Linked } from "./pullLinks.ts";

type Quote = Awaited<ReturnType<typeof quoteMapping>>["estimate"];
export type Estimate = Quote & { prs?: number[] };
export type GroupJob = MappingJob & { prs: number[] };
export type Target = { number: number; fingerprint: string };
export type Group = { job: GroupJob; targets: (Target & { quote: string })[] };

export async function estimateGroup(
  prs: number[],
  linked: Linked[],
  fingerprint: (entry: Linked) => string,
  quote: (entry: Linked, fingerprint: string) => Promise<Quote>,
) {
  const targets: Group["targets"] = [];
  let estimate: Estimate | undefined;
  for (const number of prs) {
    const entry = linked.find((l) => l.pull.number === number);
    if (!entry || entry.pull.refreshError)
      throw Error("Refresh GitHub and check the selected PRs.");
    const fp = fingerprint(entry);
    const q = await quote(entry, fp);
    targets.push({ number, fingerprint: fp, quote: q.quote });
    if (!estimate) estimate = { ...q, prs, coverage: { ...q.coverage } };
    else {
      estimate.tokens += q.tokens;
      estimate.batches += q.batches;
      for (const k of ["included", "sent", "files", "lines"] as const)
        estimate.coverage[k] += q.coverage[k];
    }
  }
  if (!estimate) throw Error("Refresh GitHub and select a PR.");
  estimate.quote = hash(JSON.stringify(targets));
  return { targets, estimate };
}

export function groupJob(
  estimate: Estimate,
  fingerprint: string,
  version: number,
  now: number,
): GroupJob {
  return {
    prs: estimate.prs!,
    id: randomUUID(),
    version,
    fingerprint,
    quote: estimate.quote,
    agent: estimate.provider,
    strategy: estimate.strategy,
    reason: "manual",
    status: "queued",
    progress: 0,
    total: estimate.batches,
    due: now,
  };
}

export function groupMatches(
  group: Group,
  linked: Linked[],
  fingerprint: (entry: Linked) => string,
) {
  return group.targets.every((t) =>
    linked.some(
      (l) =>
        l.pull.number === t.number &&
        !l.pull.refreshError &&
        fingerprint(l) === t.fingerprint &&
        (group.job.status !== "complete" ||
          (l.mappingResult?.fingerprint === t.fingerprint &&
            l.mappingJob?.quote === t.quote)),
    ),
  );
}

// Validate the whole result before replacing any per-PR mapping.
export function publishGroup(
  group: Group,
  results: MappingResult[],
  linked: Linked[],
) {
  if (
    group.targets.length !== results.length ||
    group.targets.some((t, i) => t.fingerprint !== results[i]?.fingerprint)
  )
    throw Error("Analysis superseded.");
  for (const [i, target] of group.targets.entries()) {
    const entry = linked.find((l) => l.pull.number === target.number)!;
    entry.mappingResult = results[i];
    const { prs: _prs, ...job } = group.job;
    entry.mappingJob = {
      ...job,
      fingerprint: target.fingerprint,
      quote: target.quote,
      status: "complete",
      tokens: results[i]!.tokens,
    };
  }
}
