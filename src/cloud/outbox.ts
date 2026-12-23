import { randomInt, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { createStore } from "../store.ts";
import { planScene } from "../plan/scene.ts";
import type { PlanRecord } from "../plan/schema.ts";
import lockfile from "proper-lockfile";
import { z } from "zod";
import {
  hash,
  DrawingUnavailable,
  RequestError,
  type Credential,
  type Device,
} from "./firebase.ts";

const binding = z.object({
  id: z.string().regex(/^[A-Za-z0-9]{20}$/),
  localTime: z.string(),
  base: z.string().optional(),
  proposed: z.string().optional(),
  pending: z.string().optional(),
  syncPublic: z.boolean().optional(),
});
type Binding = z.infer<typeof binding>;
function newId() {
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from({ length: 20 }, () => chars[randomInt(chars.length)]).join(
    "",
  );
}

// Persist the ID before the first commit so retrying a lost response is idempotent.
async function push(device: Device, state: Binding) {
  const { id, pending: content } = state;
  if (!content) return;
  const next = hash(content);
  if (!state.base) {
    try {
      await device.create(id, content);
      state.base = next;
      state.pending = undefined;
      return;
    } catch (error) {
      if (!(error instanceof RequestError && error.status === 409)) throw error;
    }
  }
  const remote = await device.load(id);
  if (remote.hash === next) {
    state.base = next;
    state.proposed = undefined;
  } else if (
    // Retries queued by older clients still require review on public links.
    (remote.visibility === "private" || state.syncPublic === true) &&
    remote.hash === (state.proposed ?? state.base)
  ) {
    await device.replace(id, content, remote.version);
    state.base = next;
    state.proposed = undefined;
  } else {
    await device.propose(id, content);
    state.base ??= remote.hash;
    state.proposed = next;
  }
  state.pending = undefined;
}

export function outbox(home: string) {
  const directory = (c: Credential) =>
    join(home, "cloud", hash(c.id + "\0" + c.owner));
  const plans = createStore(home).plans;
  const locations = new Map<string, { project: string; name: string }>();
  const filename = (root: string, key: string) =>
    hash(root + "\0" + key) + ".json";

  // The existing binding identifies both the installation and the exact
  // worktree. Never recover by project name alone or publish during recovery.
  async function matches(c: Credential, id: string, record: PlanRecord) {
    const { root, key } = planScene(record);
    const raw = await readFile(
      join(directory(c), filename(root, key)),
      "utf8",
    ).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!raw) return false;
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return false;
    }
    const saved = binding.safeParse(data);
    return (
      saved.success &&
      saved.data.id === id &&
      !!saved.data.base &&
      !saved.data.pending &&
      saved.data.localTime === record.updatedAt
    );
  }

  async function originalDirectory(root: string) {
    return lstat(root).then(
      (s) => s.isDirectory(),
      () => false,
    );
  }

  async function recover(c: Credential, id: string) {
    const cached = locations.get(id);
    const record = cached && (await plans.load(cached.project, cached.name));
    if (record && (await matches(c, id, record))) {
      if (await originalDirectory(record.root)) return planScene(record);
      return;
    }
    // Older installations have no reverse index. Build it lazily after
    // authenticating the browser. Cache only the lookup, never file contents.
    for (const candidate of (await plans.list()).records) {
      if (!(await matches(c, id, candidate))) continue;
      if (!(await originalDirectory(candidate.root))) return;
      locations.set(id, {
        project: candidate.project,
        name: candidate.plan.name,
      });
      return planScene(candidate);
    }
  }

  type Revision = { content: string; localTime: string };
  async function sync(
    credential: Credential,
    authorize: () => Promise<Device>,
    name: string,
    revision?: Revision,
  ) {
    const dir = directory(credential);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, name);
    const unlock = await lockfile.lock(path, {
      realpath: false,
      retries: { retries: 8, minTimeout: 50, maxTimeout: 1500 },
    });
    try {
      const raw = await readFile(path, "utf8").catch((e) => {
        if (e.code === "ENOENT") return null;
        throw e;
      });
      const state: Binding = raw
        ? binding.parse(JSON.parse(raw))
        : { id: newId(), localTime: "" };
      const save = async () => {
        const temp = path + "." + randomUUID() + ".tmp";
        await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
        await rename(temp, path);
      };
      if (revision) {
        if (revision.localTime < state.localTime)
          throw new Error("A newer drawing already exists.");
        state.localTime = revision.localTime;
        state.pending = revision.content;
        state.syncPublic = true;
        await save();
      }
      if (state.pending) {
        try {
          await push(await authorize(), state);
          state.syncPublic = undefined;
        } catch (error) {
          // Deletion is final. Never keep polling or recreate a removed drawing.
          if (error instanceof DrawingUnavailable) {
            state.pending = undefined;
            await save();
          }
          throw error;
        }
        await save();
      }
      return { id: state.id, review: !!state.proposed };
    } finally {
      await unlock();
    }
  }
  return {
    recover,
    async publish(
      credential: Credential,
      authorize: () => Promise<Device>,
      root: string,
      key: string,
      revision: Revision,
    ) {
      return sync(credential, authorize, filename(root, key), revision);
    },
    async pending(c: Credential) {
      const dir = directory(c);
      const files = await readdir(dir).catch((e) => {
        if (e.code === "ENOENT") return [];
        throw e;
      });
      const names: string[] = [];
      for (const name of files) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        if (
          binding.parse(JSON.parse(await readFile(join(dir, name), "utf8")))
            .pending
        )
          names.push(name);
      }
      return names;
    },
    retry: (device: Device, name: string) =>
      sync(device.credential, async () => device, name),
  };
}
