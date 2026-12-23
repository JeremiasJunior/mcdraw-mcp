import { randomUUID } from "node:crypto";
import { z } from "zod";

export const event = z.enum(["linked", "push", "merged"]);
export const preferences = z
  .object({
    agent: z.enum(["claude", "codex"]),
    mode: z.enum(["manual", "ask", "automatic"]),
    events: z.array(event).max(3),
  })
  .strict()
  .refine(
    (p) => p.mode !== "automatic" || p.events.length > 0,
    "Select at least one event.",
  );
export type Preferences = z.infer<typeof preferences>;
export const defaults: Preferences = {
  agent: "claude",
  mode: "ask",
  events: ["linked", "push"],
};
export const controls = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("settings"),
      scope: z.enum(["project", "diagram", "inherit"]),
      value: preferences.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("start"),
      agent: preferences.shape.agent.optional(),
      automatic: z.boolean().optional(),
      force: z.boolean().optional(),
    })
    .strict(),
  z.object({ kind: z.literal("dismiss"), key: z.string().max(300) }).strict(),
  z.object({ kind: z.literal("cancel") }).strict(),
]);
type Event = z.infer<typeof event>;
export type Job = {
  id: string;
  version: number;
  fingerprint: string;
  agent: Preferences["agent"];
  reason: Event | "manual";
  status: "queued" | "running" | "complete" | "failed" | "cancelled";
  due: number;
  started?: number;
  finished?: number;
  progress: number;
  total: number;
  error?: string;
  tokens?: number;
  force?: boolean;
  duration?: number;
};
export type Automation = {
  settings?: Preferences;
  job?: Job;
  notice?: { key: string; reason: Event };
};
export type Update = Pick<Job, "progress" | "total" | "tokens"> & {
  id: string;
  status: "running" | "failed" | "complete";
  error?: string;
};
export const active = (job?: Job) =>
  job?.status === "queued" || job?.status === "running";

export function advance(
  state: Automation,
  config: Preferences,
  opts: {
    fingerprint?: string;
    version: number;
    reason?: Event;
    notification: string;
    complete: boolean;
    offline: boolean;
    control?: z.infer<typeof controls>;
    now: number;
  },
) {
  const { now, control, fingerprint, version, reason, notification } = opts;
  const job = state.job;
  const cancel = () => {
    if (!job || !active(job)) return;
    job.status = "cancelled";
    job.finished = now;
  };
  if (
    job &&
    active(job) &&
    (((job.version === version || reason) && job.fingerprint !== fingerprint) ||
      (job.reason !== "manual" &&
        (config.mode !== "automatic" ||
          !config.events.includes(job.reason) ||
          config.agent !== job.agent)))
  )
    cancel();
  if (control?.kind === "cancel") {
    cancel();
    delete state.notice;
    return;
  }
  if (control?.kind === "dismiss" && control.key === state.notice?.key)
    delete state.notice;
  if (reason || config.mode !== "ask") delete state.notice;
  const manual = control?.kind === "start";
  if (manual && (!fingerprint || opts.offline))
    throw new Error("Refresh GitHub and link a PR before analyzing.");
  if (!fingerprint || (!manual && !reason)) return;
  if (opts.complete && !(manual && control.force)) {
    delete state.notice;
    return;
  }
  if (!manual) {
    if (config.mode === "ask") {
      state.notice = { key: notification, reason: reason! };
      return;
    }
    if (config.mode !== "automatic" || !config.events.includes(reason!)) return;
  }
  if (job && active(job) && job.fingerprint === fingerprint) {
    if (manual && job.status === "queued") job.due = now;
    return;
  }
  if (active(job) && manual)
    throw new Error("Cancel the active analysis first.");
  state.job = {
    id: randomUUID(),
    version,
    fingerprint,
    agent: manual ? (control.agent ?? config.agent) : config.agent,
    reason: manual ? "manual" : reason!,
    status: "queued",
    progress: 0,
    total: 0,
    due: now + (!manual && reason === "push" ? 120000 : 0),
    force: manual && control.force,
  };
  delete state.notice;
}
export function updateJob(state: Automation, update: Update, now: number) {
  const job = state.job;
  if (!job || job.id !== update.id || !active(job))
    throw new Error("Analysis superseded.");
  job.started ??= now;
  Object.assign(job, update);
  if (!active(job)) {
    job.finished = now;
    job.duration = now - job.started;
  }
}
