import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import lockfile from "proper-lockfile";
import { z } from "zod";
import {
  authenticate,
  digest,
  download,
  manifestURL,
  newer,
  release,
  releaseKey,
  runtimeURL,
  type Release,
} from "./release.ts";
import type { UpdateCommand, UpdateStatus } from "./protocol.ts";

const stateSchema = z.object({
  installation: z.string().uuid(),
  mode: z.enum(["ask", "auto", "notify"]),
  latest: release.optional(),
  staged: release.optional(),
  current: release.optional(),
  previous: release.optional(),
  checked: z.number().optional(),
  attempt: z.number().optional(),
  error: z.enum(["check", "install"]).optional(),
  until: z.number().optional(),
  updated: z.boolean().optional(),
});
type State = z.infer<typeof stateSchema>;
type Options = {
  home: string;
  dist: string;
  version: string;
  key?: string;
  get?: typeof download;
  clock?: () => number;
};
export type Candidate = { url: URL; version: string; sha256: string };
const ticket = (r?: Release) => r && digest(r.signature);
const hour = 3600000;

async function atomic(file: string, data: string | Buffer) {
  const temp = file + "." + randomUUID();
  await writeFile(temp, data, { mode: 0o600, flag: "wx" });
  await rename(temp, file);
}

// A single installation may serve several projects and stdio sessions.
// Keep network work outside the state lock. The browser supplies intent only.
export function manager({
  home,
  dist,
  version,
  key = releaseKey,
  get = download,
  clock = Date.now,
}: Options) {
  const folder = join(home, "updates", digest(dist));
  const file = join(folder, "settings.json");
  const versions = join(dist, "versions");
  const artifact = (r: Release) =>
    join(versions, r.version + "-" + r.sha256 + ".mjs");
  const usable = (r?: Release): r is Release =>
    !!r && r.api === 1 && newer(r.version, version);
  const installed = (s: State) =>
    usable(s.current) ? s.current.version : version;
  const available = (s: State) =>
    !!s.latest && newer(s.latest.version, installed(s));
  let running: Promise<void> | undefined;
  let activeVersion = version;
  let closed = false;
  async function state<T>(task: (s: State) => Promise<T> | T) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const unlock = await lockfile.lock(file, {
      realpath: false,
      stale: 30000,
      retries: { retries: 12, minTimeout: 15, maxTimeout: 250 },
    });
    try {
      const raw = await readFile(file, "utf8").catch((e) => {
        if (e.code !== "ENOENT") throw e;
        return "";
      });
      const s: State = raw
        ? stateSchema.parse(JSON.parse(raw))
        : { installation: randomUUID(), mode: "ask" };
      for (const r of [s.latest, s.staged, s.current, s.previous])
        if (r) authenticate(r, key);
      if (s.staged && !usable(s.staged)) delete s.staged;
      if (s.current && !usable(s.current)) {
        delete s.current;
        delete s.previous;
        delete s.updated;
      }
      const result = await task(s);
      const next = JSON.stringify(s);
      if (next !== raw) await atomic(file, next);
      return result;
    } finally {
      await unlock();
    }
  }
  async function valid(r: Release) {
    const path = artifact(r);
    return (
      (await lstat(path)).isFile() && digest(await readFile(path)) === r.sha256
    );
  }
  async function stage(r: Release, manual: boolean) {
    if (!usable(r)) return;
    try {
      const data = await get(runtimeURL(r), 8 * 1024 * 1024);
      if (digest(data) !== r.sha256) throw Error("Invalid runtime");
      await mkdir(versions, { recursive: true, mode: 0o700 });
      if (!(await lstat(versions)).isDirectory())
        throw Error("Invalid runtime directory");
      await atomic(artifact(r), data);
      await state((s) => {
        if (
          !closed &&
          (manual || s.mode === "auto") &&
          ticket(s.latest) === ticket(r) &&
          available(s)
        ) {
          s.staged = r;
          delete s.error;
        }
      });
    } catch {
      await state((s) => {
        if (ticket(s.latest) === ticket(r)) s.error = "install";
      });
    }
  }
  async function fetchRelease(
    reason: "timer" | "open" | "check" | "enable" | "install",
    requested?: string,
  ) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const unlock = await lockfile.lock(join(folder, "network"), {
      realpath: false,
      stale: 60000,
      retries:
        reason === "timer"
          ? 0
          : { retries: 40, minTimeout: 50, maxTimeout: 850 },
    });
    try {
      const plan = await state((s) => {
        if (closed) return;
        if (reason === "install") {
          if (!available(s) || ticket(s.latest) !== requested || s.staged)
            return;
          return { target: s.latest };
        }
        if (reason === "enable" && available(s) && !s.staged)
          return { target: s.latest };
        const age = clock() - (s.attempt ?? 0);
        if (
          reason !== "check" &&
          s.attempt &&
          age >= 0 &&
          age < (reason === "timer" ? hour : 60000)
        )
          return;
        s.attempt = clock();
        return { target: undefined };
      });
      if (!plan) return;
      if (plan.target) return await stage(plan.target, reason === "install");
      try {
        const r = authenticate(
          JSON.parse((await get(manifestURL, 4096)).toString("utf8")),
          key,
        );
        const auto = await state((s) => {
          if (
            s.latest &&
            (newer(s.latest.version, r.version) ||
              (r.version === s.latest.version &&
                ticket(r) !== ticket(s.latest)))
          )
            throw Error("Invalid release order");
          if (s.latest?.version !== r.version) {
            delete s.until;
            delete s.staged;
            delete s.updated;
          }
          s.latest = r;
          s.checked = clock();
          if (s.error === "check" || !available(s)) delete s.error;
          return s.mode === "auto" && available(s) && !s.staged;
        });
        if (auto) await stage(r, false);
      } catch {
        await state((s) => {
          s.error = "check";
        });
      }
    } finally {
      await unlock();
    }
  }
  function check(
    reason: "open" | "timer" | "enable" | "check" | "install",
    requested?: string,
  ) {
    if (running && (reason === "timer" || reason === "open")) return running;
    const next = (running ?? Promise.resolve())
      .then(() => fetchRelease(reason, requested))
      .catch(async (e) => {
        if (e.code !== "ELOCKED" || reason !== "timer")
          await state((s) => {
            s.error = "check";
          }).catch(() => {});
      })
      .finally(() => {
        if (running === next) running = undefined;
      });
    running = next;
    return next;
  }
  async function request(op: UpdateCommand): Promise<UpdateStatus> {
    await state((s) => {
      if ("installation" in op && s.installation !== op.installation)
        throw Error("Wrong installation");
      if (op.action === "enable") {
        s.mode = "auto";
        delete s.until;
      }
      if (op.action === "notify") {
        s.mode = "notify";
        delete s.staged;
      }
      if (
        op.action === "later" &&
        ticket(s.latest) === op.ticket &&
        available(s)
      )
        s.until = clock() + 24 * hour;
      if (op.action === "dismiss" && ticket(s.current) === op.ticket)
        delete s.updated;
    });
    if (op.action === "check" || op.action === "install")
      await check(op.action, op.action === "install" ? op.ticket : undefined);
    if (op.action === "enable" || op.action === "open") void check(op.action);
    return state((s) => ({
      installation: s.installation,
      mode: s.mode,
      installed: activeVersion,
      latest: s.latest?.version,
      ticket: ticket(s.latest),
      available: available(s),
      checked: s.checked,
      manual: available(s) && s.latest?.api !== 1,
      deferred: (s.until ?? 0) > clock(),
      waiting: !!s.staged || installed(s) !== activeVersion,
      updated: !!s.updated && activeVersion === installed(s),
      error: s.error,
    }));
  }
  async function candidate(): Promise<Candidate | undefined> {
    return state(async (s) => {
      for (const slot of ["staged", "current", "previous"] as const) {
        const r = s[slot];
        if (!usable(r)) continue;
        if (await valid(r).catch(() => false)) {
          if (slot === "previous") {
            s.current = r;
            delete s.previous;
          }
          return {
            url: pathToFileURL(artifact(r)),
            version: r.version,
            sha256: r.sha256,
          };
        }
        delete s[slot];
        delete s.updated;
        s.error = "install";
      }
      return undefined;
    });
  }
  // Only switch after the new runtime has started and exposed its tool list.
  async function activate(c: Candidate, swap: () => boolean) {
    return state((s) => {
      const r = s.staged ?? s.current;
      if (!r || r.sha256 !== c.sha256 || r.version !== c.version || !swap())
        return false;
      activeVersion = c.version;
      if (s.staged) {
        s.previous = s.current;
        s.current = s.staged;
        delete s.staged;
        s.updated = true;
        delete s.error;
      }
      return true;
    });
  }
  async function reject(c: Candidate) {
    await state((s) => {
      if (s.staged?.sha256 === c.sha256 && s.staged.version === c.version)
        delete s.staged;
      else if (
        s.current?.sha256 === c.sha256 &&
        s.current.version === c.version
      ) {
        s.current = s.previous;
        delete s.previous;
        delete s.updated;
      }
      s.error = "install";
    });
  }
  return {
    request,
    check,
    candidate,
    activate,
    reject,
    base() {
      activeVersion = version;
    },
    close() {
      closed = true;
    },
  };
}
export type Updates = ReturnType<typeof manager>;
