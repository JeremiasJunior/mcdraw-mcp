import assert from "node:assert/strict";
import {
  channel,
  ephemeral,
  nonce,
  sessionLifetime,
} from "../src/cloud/session.ts";
import { sessions } from "../src/cloud/handshake.ts";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createBridge } from "../src/cloud/bridge.ts";
import {
  DrawingUnavailable,
  Revoked,
  RequestError,
  hash,
  type Device,
} from "../src/cloud/firebase.ts";
import { outbox } from "../src/cloud/outbox.ts";
import { createStore } from "../src/store.ts";
import { planScene } from "../src/plan/scene.ts";
import { parsePlan } from "../src/plan/schema.ts";
import { storagePlan } from "./planFixture.ts";

const credential = {
  owner: "owner",
  id: "anonymous-installation",
  refresh: "fake-refresh",
};
async function temporary(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "mcdraw-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}
function fake(overrides: Partial<Device>): Device {
  const unexpected = async () => assert.fail("unexpected remote operation");
  return {
    credential,
    createChallenge: unexpected,
    consumeChallenge: unexpected,
    revision: unexpected,
    create: unexpected,
    load: unexpected,
    verifyOwnership: unexpected,
    replace: unexpected,
    propose: unexpected,
    ...overrides,
  };
}

test("a lost commit response survives restart, stays with the device and reuses its ID", async (t) => {
  const home = await temporary(t);
  const ids: string[] = [];
  const device = fake({
    async create(id) {
      ids.push(id);
      if (ids.length === 1) throw new Error("offline");
      throw new RequestError(409);
    },
    async load(id) {
      ids.push(id);
      return { visibility: "private", hash: hash("snapshot"), version: "1" };
    },
  });
  await assert.rejects(
    outbox(home).publish(
      credential,
      async () => device,
      "/sensitive/root",
      "project/secret-plan",
      { content: "snapshot", localTime: "1" },
    ),
    /offline/,
  );
  const queue = outbox(home);
  assert.deepEqual(
    await queue.pending({ ...credential, id: "second-installation" }),
    [],
  );
  assert.deepEqual(
    await queue.pending({ ...credential, owner: "second-account" }),
    [],
  );
  const pending = await queue.pending(credential);
  assert.equal(pending.length, 1);
  const raw = await readFile(
    join(
      home,
      "cloud",
      hash(credential.id + "\0" + credential.owner),
      pending[0]!,
    ),
    "utf8",
  );
  assert.doesNotMatch(raw, /sensitive|secret-plan|fake-refresh|fake-key/);
  const receipt = await queue.retry(device, pending[0]!);
  assert.deepEqual(ids, [receipt.id, receipt.id, receipt.id]);
  assert.deepEqual(await queue.pending(credential), []);
});

test("public updates reuse the link, protect online edits and resume after approval", async (t) => {
  const queue = outbox(await temporary(t));
  let current = "v1";
  let draft = "";
  const device = fake({
    async create() {},
    async load() {
      return {
        visibility: "public",
        hash: hash(current),
        version: "timestamp",
      };
    },
    async replace(_id, content, version) {
      assert.equal(version, "timestamp");
      current = content;
    },
    async propose(_id, content) {
      draft = content;
    },
  });
  const publish = (content: string) =>
    queue.publish(credential, async () => device, "/root", "plan", {
      localTime: content,
      content,
    });
  const { id } = await publish("v1");
  assert.deepEqual(await publish("v2"), { id, review: false });
  assert.equal(current, "v2");
  assert.equal(draft, "");
  current = "web edit";
  assert.deepEqual(await publish("v3"), { id, review: true });
  assert.equal(current, "web edit");
  assert.equal(draft, "v3");
  current = draft;
  assert.deepEqual(await publish("v4"), { id, review: false });
  assert.equal(current, "v4");
});

test("an old queued public update stays private on upgrade", async (t) => {
  const home = await temporary(t);
  const directory = join(
    home,
    "cloud",
    hash(credential.id + "\0" + credential.owner),
  );
  const name = hash("root\0plan") + ".json";
  const id = "a".repeat(20);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, name),
    JSON.stringify({ id, localTime: "2", base: hash("old"), pending: "new" }),
  );
  let draft = "";
  const device = fake({
    async load() {
      return { visibility: "public", hash: hash("old"), version: "1" };
    },
    async propose(_id, content) {
      draft = content;
    },
  });
  assert.deepEqual(await outbox(home).retry(device, name), {
    id,
    review: true,
  });
  assert.equal(draft, "new");
});

test("a failed private write becomes a draft after an online edit and never recreates a deletion", async (t) => {
  const queue = outbox(await temporary(t));
  let attempts = 0;
  let draft = "";
  const device = fake({
    async create() {
      return;
    },
    async load() {
      attempts++;
      if (attempts === 3) throw new DrawingUnavailable();
      return {
        visibility: "private",
        hash: hash(attempts === 1 ? "initial" : "edited"),
        version: "v1",
      };
    },
    async replace(_id, _content, version) {
      assert.equal(version, "v1");
      throw new RequestError(409);
    },
    async propose(_id, content) {
      draft = content;
    },
  });
  const publish = (localTime: string, content: string) =>
    queue.publish(credential, async () => device, "/root", "plan", {
      localTime,
      content,
    });
  const first = await publish("1", "initial");
  await assert.rejects(publish("2", "new"), RequestError);
  const pending = await queue.pending(credential);
  assert.deepEqual(await queue.retry(device, pending[0]!), {
    id: first.id,
    review: true,
  });
  assert.equal(draft, "new");
  await assert.rejects(publish("1", "stale"), /newer drawing/);
  await assert.rejects(publish("3", "later"), DrawingUnavailable);
  assert.deepEqual(await queue.pending(credential), []);
});

test("the bridge requires the hosted origin, a confirmed session and a cited file inside the project", async (t) => {
  const home = await temporary(t);
  const root = join(home, "project");
  await mkdir(join(root, "api/src/models"), { recursive: true });
  await writeFile(join(home, "outside"), "not accessible");
  await symlink(join(home, "outside"), join(root, "api/src/models/session.ts"));
  const origin = "https://example.test";
  let revoked = false;
  let pauseOwnership: (() => Promise<void>) | undefined;
  const challenges = new Map<string, string>();
  let confirmed = "";
  const access: Parameters<typeof createBridge>[2] = {
    read: async () => credential,
    recover: async (_c, key) => (key === id ? scene : undefined),
    authorize: async () =>
      fake({
        createChallenge: async (id, digest) => {
          challenges.set(id, digest);
        },
        consumeChallenge: async (id, digest) => {
          assert.equal(challenges.get(id), digest);
          if (confirmed !== digest) throw new Revoked();
          challenges.delete(id);
        },
        verifyOwnership: async () => {
          await pauseOwnership?.();
          if (revoked) throw new Revoked();
          return 1;
        },
      }),
  };
  const bridge = createBridge(origin, async () => assert.fail(), access);
  const port = await bridge.listen();
  t.after(() => bridge.close());
  const id = "a".repeat(20);
  const scene = planScene({
    plan: parsePlan(storagePlan),
    project: "test",
    root,
    updatedAt: "1",
  });
  bridge.published(scene);
  const post = (route: string, data: object, from = origin) =>
    fetch("http://127.0.0.1:" + port + "/session/" + route, {
      method: "POST",
      body: JSON.stringify(data),
      headers: { origin: from, "content-type": "application/json" },
    });
  async function begin() {
    const pair = await ephemeral();
    const hello = await (
      await post("start", { publicKey: pair.publicKey })
    ).json();
    return channel(
      pair.privateKey,
      "client",
      origin,
      port,
      credential.owner,
      pair.publicKey,
      hello,
    );
  }
  const capability = await (await post("capabilities", {})).json();
  assert.deepEqual(Object.keys(capability).sort(), ["startedAt", "visualGit"]);
  assert.equal(capability.visualGit, true);
  assert.ok(Number.isSafeInteger(capability.startedAt));
  assert.equal(
    (await post("capabilities", {}, "https://wrong.test")).status,
    403,
  );
  assert.equal(challenges.size, 0);
  const first = await begin();
  const invalid = { id: first.id, proof: await first.proof() };
  assert.equal((await post("finish", invalid)).status, 403);
  confirmed = first.digest;
  assert.equal((await post("finish", invalid)).status, 403);
  const key = await begin();
  assert.equal(bridge.busy(), true);
  confirmed = key.digest;
  const finish = { id: key.id, proof: await key.proof() };
  const answer = await (await post("finish", finish)).json();
  assert.ok(await key.verify(answer.proof));
  assert.equal(bridge.busy(), false);
  assert.equal(await key.verify(finish.proof), false);
  assert.equal((await post("finish", finish)).status, 403);
  const call = async (operation: object, from = origin, request = nonce()) =>
    post(
      "request",
      { id: key.id, request, ...(await key.seal(request, { id, operation })) },
      from,
    );
  const update = async (updates: object) => {
    const request = nonce();
    return post("request", {
      id: key.id,
      request,
      ...(await key.seal(request, { updates })),
    });
  };
  let settingsReads = 0;
  access.updates = async () => {
    settingsReads++;
    return {
      installation: "test",
      mode: "ask",
      installed: "1.0.0",
      available: false,
      deferred: false,
      updated: false,
      manual: false,
      waiting: false,
    };
  };
  assert.equal((await update({ action: "status" })).status, 200);
  assert.equal(
    (await update({ action: "open", url: "https://invalid.example" })).status,
    403,
  );
  const authorize = access.authorize;
  access.authorize = async () => {
    throw new Revoked();
  };
  assert.equal((await update({ action: "status" })).status, 403);
  assert.equal(settingsReads, 1);
  access.authorize = authorize;
  const refs = { action: "references" };
  assert.equal((await call(refs, "https://wrong.test")).status, 403);
  const request = nonce();
  const envelope = {
    id: key.id,
    request,
    ...(await key.seal(request, { id, operation: refs })),
  };
  assert.equal(
    (await post("request", { ...envelope, request: nonce() })).status,
    403,
  );
  const result = await (await post("request", envelope)).json();
  assert.ok(Array.isArray(await key.open(request, result)));
  const project = { ...refs, includeFolder: true };
  const req = nonce();
  const response = await (await call(project, origin, req)).json();
  const info = await key.open(req, response);
  assert.deepEqual(info, {
    folder: root,
    references: await key.open(request, result),
  });
  assert.equal((await call(project, "https://wrong.test")).status, 403);
  await assert.rejects(key.open(nonce(), result));
  assert.equal((await post("request", envelope)).status, 403);
  assert.equal((await call(refs)).status, 200);
  assert.equal(
    (await call({ action: "file", item: "session-record", index: 0 })).status,
    403,
  );
  assert.equal(
    (await call({ action: "file", path: "api/src/models/session.ts" })).status,
    403,
  );
  assert.equal((await call({ action: "terminal" })).status, 403);
  // A slow ownership check for an earlier click must not undo a later one.
  const focusOn = (item: string) =>
    call({ action: "focus", view: "owners", item });
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  pauseOwnership = async () => {
    pauseOwnership = undefined;
    started();
    await hold;
  };
  const firstClick = focusOn("booking-record");
  assert.equal(await Promise.race([waiting, firstClick]), undefined);
  try {
    assert.equal((await focusOn("session-record")).status, 200);
  } finally {
    release();
  }
  assert.equal((await firstClick).status, 200);
  assert.equal(bridge.focus()?.nodeId, "session-record");
  const previousFocus = bridge.focus();
  revoked = true;
  assert.equal((await focusOn("booking-record")).status, 403);
  assert.deepEqual(bridge.focus(), previousFocus);
  assert.equal((await call(project)).status, 403);
  assert.equal((await call(refs)).status, 403);
  const close = nonce();
  await post("request", {
    id: key.id,
    request: close,
    ...(await key.seal(close, { close: true })),
  });
  revoked = false;
  assert.equal((await call(refs)).status, 401);

  // With a second agent running, an existing tab must still reach the
  // original agent at its exclusive port after that agent reloads.
  const other = createBridge(origin, async () => assert.fail(), access);
  t.after(() => other.close());
  assert.notEqual(await other.listen(), port);
  const before = await begin();
  confirmed = before.digest;
  assert.equal(
    (await post("finish", { id: before.id, proof: await before.proof() }))
      .status,
    200,
  );
  const next = createBridge(origin, async () => assert.fail(), {
    ...access,
    endpoint: bridge.endpoint,
    initialFocus: bridge.focus(),
  });
  t.after(() => next.close());
  assert.equal(await next.listen(), port);
  next.activate();
  bridge.close();
  const select = async (channel: typeof key) => {
    const request = nonce();
    const operation = {
      action: "focus",
      view: "owners",
      item: "session-record",
    };
    return post("request", {
      id: channel.id,
      request,
      ...(await channel.seal(request, { id, operation })),
    });
  };
  assert.equal((await select(before)).status, 401);
  const after = await begin();
  confirmed = after.digest;
  assert.equal(
    (await post("finish", { id: after.id, proof: await after.proof() })).status,
    200,
  );
  assert.equal((await select(after)).status, 200);
  assert.equal(next.focus()?.nodeId, "session-record");
  assert.equal(other.focus(), undefined);
});

test("challenge and session expiry, device identity and bad proofs fail closed", async () => {
  let now = 0;
  const origin = "https://example.test";
  const port = 4871;
  const server = sessions(
    origin,
    async () =>
      fake({
        createChallenge: async () => {},
        consumeChallenge: async () => {},
      }),
    () => now,
  );
  async function exchange() {
    const pair = await ephemeral();
    const hello = await server.begin(credential, port, {
      publicKey: pair.publicKey,
    });
    const key = await channel(
      pair.privateKey,
      "client",
      origin,
      port,
      credential.owner,
      pair.publicKey,
      hello,
    );
    return { key, finish: { id: key.id, proof: await key.proof() } };
  }
  const first = await exchange();
  now += 60_000;
  await assert.rejects(server.finish(credential, port, first.finish));
  const second = await exchange();
  await assert.rejects(
    server.finish(credential, port, { ...second.finish, proof: nonce() }),
  );
  const third = await exchange();
  await assert.rejects(
    server.finish({ ...credential, owner: "other" }, port, third.finish),
  );
  const { key, finish } = await exchange();
  await server.finish(credential, port, finish);
  now += sessionLifetime;
  const request = nonce();
  await assert.rejects(
    server.request(
      credential,
      port,
      { id: key.id, request, ...(await key.seal(request, {})) },
      async () => ({}),
    ),
  );
});

test("a restarted session restores only the bound revision in the original worktree", async (t) => {
  const home = await temporary(t);
  const root = join(home, "worktree-a");
  const other = join(home, "worktree-b");
  await mkdir(root);
  await mkdir(other);
  const record = {
    root,
    project: "test",
    updatedAt: "1",
    plan: parsePlan(storagePlan),
  };
  const store = createStore(home);
  await store.plans.save(record);
  const device = fake({ create: async () => {} });
  const { id } = await outbox(home).publish(
    credential,
    async () => device,
    root,
    planScene(record).key,
    { localTime: "1", content: "example" },
  );
  const restarted = outbox(home);
  assert.equal((await restarted.recover(credential, id))?.root, root);
  assert.equal(
    await restarted.recover({ ...credential, owner: "other" }, id),
    undefined,
  );
  assert.equal(
    await restarted.recover({ ...credential, id: "other" }, id),
    undefined,
  );
  await store.plans.save({ ...record, root: other });
  assert.equal(await restarted.recover(credential, id), undefined);
  await store.plans.save({ ...record, updatedAt: "2" });
  assert.equal(await restarted.recover(credential, id), undefined);
  await store.plans.save(record);
  await rm(root, { recursive: true });
  assert.equal(await restarted.recover(credential, id), undefined);
  await symlink(other, root);
  assert.equal(await restarted.recover(credential, id), undefined);
});
