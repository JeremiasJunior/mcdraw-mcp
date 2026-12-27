import {
  executeMapping,
  quoteMapping,
  type Mapper,
  type MappingJob,
  type MappingResult,
} from "./mapping.ts";
import { readdir, mkdir } from "node:fs/promises";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import {
  accountDir,
  readState,
  type State,
  type tracker,
  type Run,
} from "./tracking.ts";
import { active, type Update, type Job } from "./automation.ts";
import { AnalysisError, runAgent, type Agent } from "./agents.ts";
import { loadDiff, review } from "./review.ts";
import {
  DrawingUnavailable,
  Revoked,
  type Device,
  type Vault,
  type Credential,
} from "./firebase.ts";
import { readSnapshot } from "./snapshot.ts";
import type { PublishedPlanScene } from "../protocol.ts";

type Options = {
  home: string;
  vault: Vault;
  authorize: (c: Credential) => Promise<Device>;
  inspect: ReturnType<typeof tracker>;
  recover: (
    c: Credential,
    id: string,
  ) => Promise<PublishedPlanScene | undefined>;
  agent?: Agent;
  mapper?: Mapper;
  mappingOnly?: boolean;
  exec?: Run;
};
type Entry = { id: string; path: string; state: State; credential: Credential };
export function monitor({
  home,
  vault,
  authorize,
  inspect,
  recover,
  agent = runAgent,
  mapper,
  mappingOnly = false,
  exec,
}: Options) {
  let unlock: (() => Promise<void>) | undefined;
  let closed = false,
    busy = false;
  let running: AbortController | undefined;
  let current: Credential | null = null;
  let checkAccount = 0;
  const retry = new Map<string, number>();
  // A separate lease keeps older running MCPs from consuming mapping requests
  // as legacy conformance jobs.
  const storage = join(home, "tracking", mappingOnly ? ".mapping" : "");
  const currentJob = (s?: State) =>
    mappingOnly ? (s?.group?.job ?? s?.mappingJob) : s?.job;
  async function context(entry: Entry) {
    const c = await vault.read();
    if (
      !c ||
      c.owner !== entry.credential.owner ||
      c.id !== entry.credential.id
    )
      throw new Revoked();
    const scene = await recover(c, entry.id);
    if (!scene) throw new DrawingUnavailable();
    const device = await authorize(c);
    const latest = await device.verifyOwnership(entry.id);
    return { scene, device, latest };
  }
  async function processJob(
    entry: Entry,
    job: Job,
    controller: AbortController,
  ) {
    const { id, path } = entry;
    const { signal } = controller;
    let completed = job.progress,
      total = job.total,
      usage = job.tokens;
    const update = (status: Update["status"], error?: string): Update => ({
      id: job.id,
      status,
      error,
      progress: completed,
      total,
      tokens: usage,
    });
    const watch = setInterval(() => {
      void readState<State>(path)
        .then((s) => {
          if (currentJob(s)?.id !== job.id || !active(currentJob(s)))
            controller.abort();
        })
        .catch(() => controller.abort());
    }, 750);
    try {
      if (job.status === "running")
        throw new AnalysisError(
          "The MCP restarted during analysis. Retry to continue.",
        );
      const { scene, device, latest } = await context(entry);
      signal.throwIfAborted();
      const version = job.version;
      const start = await inspect(
        device,
        id,
        scene,
        {
          action: "implementation",
          version,
          refresh: true,
          ...(mappingOnly
            ? { mapUpdate: update("running") }
            : { update: update("running") }),
        },
        latest,
      );
      if (!start?.repo || !start.pull)
        throw new AnalysisError(
          "PR unavailable or updated. Refresh and retry.",
        );
      const plan = readSnapshot(
        (await device.revision(id, version)).content,
      ).plan;
      if (mappingOnly) {
        const task = job as MappingJob;
        const group = entry.state.group;
        const targets = group?.targets ?? [
          { ...task, number: start.pull.number },
        ];
        const results: MappingResult[] = [];
        let offset = 0,
          spent: number | undefined = 0;
        for (const target of targets) {
          signal.throwIfAborted();
          const source =
            start.pull.number === target.number
              ? {
                  pull: start.pull,
                  fingerprint: start.fingerprints.pr,
                  mappingResult: start.mappingResult,
                }
              : start.secondary?.find((l) => l.pull.number === target.number);
          if (
            !source ||
            source.pull.refreshError ||
            source.fingerprint !== target.fingerprint
          )
            throw new AnalysisError(
              "PR unavailable or updated. Refresh and retry.",
            );
          const { input, estimate } = await quoteMapping(
            scene.root,
            start.repo,
            source.pull,
            plan,
            task.strategy,
            task.agent,
            target.fingerprint,
            exec,
          );
          if (estimate.quote !== target.quote)
            throw new AnalysisError(
              "Estimate expired. Request a new estimate.",
            );
          const result = await executeMapping(
            input,
            task.agent,
            task.strategy,
            target.fingerprint,
            signal,
            async (n, count, t) => {
              completed = offset + n;
              if (!group) total = count;
              usage =
                spent === undefined || t === undefined ? undefined : spent + t;
              const ctx = await context(entry);
              const status = await inspect(
                ctx.device,
                id,
                ctx.scene,
                {
                  action: "implementation",
                  version,
                  mapUpdate: update("running"),
                },
                ctx.latest,
              );
              if (
                !status ||
                status.mappingJob?.id !== job.id ||
                (!group && status.error)
              )
                throw new AnalysisError("PR changed. Refresh first.");
            },
            mapper,
            source.mappingResult,
          );
          results.push(result);
          offset += estimate.batches;
          spent =
            spent === undefined || result.tokens === undefined
              ? undefined
              : spent + result.tokens;
        }
        signal.throwIfAborted();
        usage = spent;
        completed = total;
        const end = await context(entry);
        await inspect(
          end.device,
          id,
          end.scene,
          {
            action: "implementation",
            version,
            refresh: true,
            mapUpdate: {
              ...update("complete"),
              ...(group ? { results } : { result: results[0] }),
            },
          },
          end.latest,
        );
        return;
      }
      if (start.error || start.fingerprints.pr !== job.fingerprint)
        throw new AnalysisError(
          "PR unavailable or updated. Refresh and retry.",
        );
      const diff = await loadDiff(scene.root, start.repo, start.pull, exec);
      const { report, tokens } = await review(
        plan,
        diff,
        job,
        start.prReport,
        agent,
        signal,
        async (n, count, t) => {
          signal.throwIfAborted();
          completed = n;
          total = count;
          usage = t;
          const ctx = await context(entry);
          const result = await inspect(
            ctx.device,
            id,
            ctx.scene,
            { action: "implementation", version, update: update("running") },
            ctx.latest,
          );
          if (
            !result ||
            result.error ||
            result.fingerprints.pr !== job.fingerprint
          )
            throw new AnalysisError(
              "The source changed. Check the current PR.",
            );
          signal.throwIfAborted();
        },
      );
      signal.throwIfAborted();
      usage = tokens;
      total = completed = report.findings.length;
      const end = await context(entry);
      await inspect(
        end.device,
        id,
        end.scene,
        {
          action: "implementation",
          version,
          refresh: true,
          analysis: report,
          update: update("complete"),
        },
        end.latest,
      );
    } catch (e) {
      // Only the same job may publish or change its state. Revoked accounts
      // must not trigger new requests or any further agent invocation.
      if (signal.aborted) return;
      if (e instanceof Revoked || e instanceof DrawingUnavailable) {
        retry.set(id, Date.now() + 3600000);
        return;
      }
      const stored = await readState<State>(path);
      if (currentJob(stored)?.id !== job.id || !active(currentJob(stored)))
        return;
      const { device, scene, latest } = await context(entry);
      await inspect(
        device,
        id,
        scene,
        {
          action: "implementation",
          version: job.version,
          [mappingOnly ? "mapUpdate" : "update"]: update(
            "failed",
            e instanceof AnalysisError
              ? e.message
              : "Analysis interrupted. Refresh the PR and retry.",
          ),
        },
        latest,
      );
    } finally {
      clearInterval(watch);
    }
  }
  async function step() {
    const now = Date.now();
    if (!unlock) {
      await mkdir(storage, { recursive: true, mode: 0o700 });
      try {
        unlock = await lockfile.lock(storage, {
          stale: 15000,
          update: 4000,
          onCompromised: () => {
            unlock = undefined;
            running?.abort();
          },
        });
      } catch {
        return;
      }
    }
    if (!current || now >= checkAccount) {
      if (now < checkAccount) return;
      current = await vault.read();
      checkAccount = now + (current ? 30000 : 5000);
    }
    if (!current || closed) return;
    const root = accountDir(home, current);
    const ids = await readdir(root).catch(() => [] as string[]);
    const due: Entry[] = [],
      work: Entry[] = [];
    for (const id of ids) {
      if (!/^[a-zA-Z0-9]{20}$/.test(id) || (retry.get(id) ?? 0) > now) continue;
      const path = join(root, id, "status.json");
      const state = await readState<State>(path).catch(() => undefined);
      if (!state?.repo || state.disabled) continue;
      retry.delete(id);
      const entry = { id, path, state, credential: current };
      const job = currentJob(state);
      if (job && active(job) && job.reason === "manual" && job.due <= now)
        work.push(entry);
      else if (!mappingOnly && (state.retryAt ?? 0) <= now) due.push(entry);
    }
    if (closed || !unlock) return;
    if (!running && work.length) {
      const next = work.sort(
        (a, b) => currentJob(a.state)!.due - currentJob(b.state)!.due,
      )[0]!;
      running = new AbortController();
      void processJob(next, currentJob(next.state)!, running)
        .catch(() => retry.set(next.id, Date.now() + 120000))
        .finally(() => {
          running = undefined;
          if (closed) void release();
        });
    }
    for (const entry of due) {
      if (closed || !unlock) return;
      try {
        const { device, scene, latest } = await context(entry);
        const checked = await inspect(
          device,
          entry.id,
          scene,
          { action: "implementation" },
          latest,
        );
        if (!checked?.repo) retry.set(entry.id, Date.now() + 120000);
      } catch (e) {
        retry.set(
          entry.id,
          Date.now() +
            (e instanceof Revoked || e instanceof DrawingUnavailable
              ? 3600000
              : 120000),
        );
        if (e instanceof Revoked) {
          current = null;
          return;
        }
      }
    }
  }
  async function release() {
    const done = unlock;
    unlock = undefined;
    await done?.().catch(() => {});
  }
  async function tick() {
    if (busy || closed) return;
    busy = true;
    try {
      await step();
    } finally {
      busy = false;
      if (closed && !running) await release();
    }
  }
  function wake() {
    void tick().catch(() => {
      checkAccount = Date.now() + 30000;
    });
  }
  const timer = setInterval(wake, 2500);
  timer.unref();
  wake();
  return {
    tick,
    busy: () => busy || !!running,
    close() {
      closed = true;
      clearInterval(timer);
      running?.abort();
      if (!busy && !running) void release();
    },
  };
}
