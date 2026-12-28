import { firstFile } from "../src/cloud/filePurpose.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  mkdir,
  mkdtemp,
  rm,
  writeFile,
  rename,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  command,
  tracker,
  type Run,
  accountDir,
  savePrivate,
} from "../src/cloud/tracking.ts";
import {
  gitFile,
  gitLayers,
  gitSource,
  type GitMark,
} from "../src/cloud/visualGit.ts";
import type { Device } from "../src/cloud/firebase.ts";
import { snapshot } from "../src/cloud/snapshot.ts";
import { planScene, placePlan } from "../src/plan/scene.ts";
import { parsePlan } from "../src/plan/schema.ts";
import { storagePlan } from "./planFixture.ts";

const path = "api/src/models/session.ts",
  other = "api/src/models/agent.ts";
function request(m: GitMark) {
  const { layer, version, fingerprint, index, item } = m;
  return gitFile.parse({
    action: "gitFile",
    layer,
    version,
    fingerprint,
    index,
    item,
  });
}
async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "git-layers-")),
    root = join(home, "repo");
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(root, "api/src/models"), { recursive: true });
  const git = (...args: string[]) => command(root, "git", args);
  const commit = async () => {
    await git("add", "-A");
    await git(
      "-c",
      "user.email=test@example.org",
      "-c",
      "user.name=test",
      "commit",
      "-m",
      "fixture",
    );
    return git("rev-parse", "HEAD");
  };
  await git("init", "-b", "main");
  await writeFile(join(root, path), "base\n\n");
  await writeFile(join(root, other), "before\n");
  const base = await commit();
  await git(
    "remote",
    "add",
    "origin",
    "https://github.com/example/booking.git",
  );
  const pull = {
    number: 1,
    headRefName: "main",
    headRefOid: base,
    baseRefOid: base,
    title: "Test",
    state: "OPEN",
    isCrossRepository: false,
  };
  const scene = planScene({
    root,
    plan: parsePlan(storagePlan),
    project: "test",
    updatedAt: "1",
  });
  const device = {
    credential: { owner: "owner", id: "device" },
    verifyOwnership: async () => 1,
    revision: async () => ({ content: snapshot(await placePlan(scene)) }),
  } as unknown as Device;
  const id = "a".repeat(20);
  const recent: (typeof pull)[] = [];
  const exec: Run = async (cwd, bin, args, raw) =>
    bin === "git"
      ? command(cwd, bin, args, raw)
      : JSON.stringify(
          args[1] === "list"
            ? recent
            : (recent.find((p) => p.number === Number(args[2])) ?? pull),
        );
  const inspect = tracker(home, exec);
  const read = async (link = false) =>
    (await inspect(
      device,
      id,
      scene,
      {
        action: "implementation",
        refresh: true,
        ...(link ? { link: { pr: "1" } } : {}),
      },
      1,
    ))!;
  return {
    recent,
    inspect,
    git,
    commit,
    home,
    scene,
    device,
    id,
    pull,
    root,
    read,
    base,
  };
}
test("merged PR files stay available when its branch has been removed", async (t) => {
  const { root, commit, pull, scene, read } = await fixture(t);
  await writeFile(join(root, path), "merged\n");
  pull.headRefOid = await commit();
  pull.headRefName = "removed";
  pull.state = "MERGED";
  const state = await read(true);
  assert.equal(state.local.missing, true);
  const layers = await gitLayers(scene, state);
  assert.equal(layers.local.marks.length, 0);
  assert.match(layers.local.error!, /No matching local branch/);
  assert.equal(
    (await gitSource(scene, state, request(layers.pr.marks[0]!))).text,
    "merged\n",
  );
});
test("PR uses merge base, Local uses PR head and updated files cannot reuse stale handles", async (t) => {
  const { root, git, commit, pull, scene, read, base } = await fixture(t);
  await git("switch", "-c", "base");
  await writeFile(join(root, other), "upstream\n");
  pull.baseRefOid = await commit();
  await git("switch", "main");
  await writeFile(join(root, path), "pr \n\n");
  pull.headRefOid = await commit();
  await writeFile(join(root, path), "local\n");
  const state = await read(true),
    layers = await gitLayers(scene, state);
  assert.equal(layers.pr.base, base);
  assert.equal(layers.local.base, pull.headRefOid);
  assert.equal(layers.pr.total, 1);
  const pr = request(layers.pr.marks[0]!),
    local = request(layers.local.marks[0]!);
  assert.deepEqual(await gitSource(scene, state, pr), {
    path,
    line: 1,
    before: "base\n\n",
    text: "pr \n\n",
  });
  assert.equal((await gitSource(scene, state, local)).text, "local\n");
  await assert.rejects(
    gitSource(scene, state, { ...pr, item: "agent-record" }),
  );
  assert.throws(() => gitFile.parse({ ...pr, path: "other.ts" }));
  await writeFile(join(root, path), "changed again\n");
  const updated = await read();
  await assert.rejects(gitSource(scene, updated, local));
  assert.equal((await gitSource(scene, updated, pr)).text, "pr \n\n");
});
test("working tree includes staged changes, new files, deletions and refuses symlinks and binary", async (t) => {
  const { root, git, scene, read, commit, home } = await fixture(t);
  await rm(join(root, path));
  await writeFile(join(root, other), "staged\n");
  await git("add", other);
  let state = await read();
  const local = async () =>
    (await gitLayers(scene, state)).local.marks.find((m) => m.path === path)!;
  assert.equal((await local()).kind, "deleted");
  assert.equal(
    (await gitSource(scene, state, request(await local()))).text,
    "",
  );
  assert.equal((await gitLayers(scene, state)).local.total, 2);
  await commit();
  await writeFile(join(root, path), "brand new");
  state = await read();
  assert.equal((await local()).kind, "added");
  assert.equal(
    (await gitSource(scene, state, request(await local()))).before,
    "",
  );
  await writeFile(join(root, path), Buffer.from([0, 1, 2]));
  state = await read();
  await assert.rejects(gitSource(scene, state, request(await local())));
  await rm(join(root, path));
  await symlink(join(home, "outside"), join(root, path));
  await writeFile(join(home, "outside"), "outside");
  state = await read();
  await assert.rejects(gitSource(scene, state, request(await local())));
});
test("selected worktree and renames retain the original citation even without an open checkout", async (t) => {
  const { root, git, read, scene, home, pull, commit } = await fixture(t);
  const moved = "api/src/models/session data.ts";
  await rename(join(root, path), join(root, moved));
  pull.headRefOid = await commit();
  const cwd = join(home, "feature tree");
  await git("worktree", "add", "-b", "feature", cwd);
  pull.headRefName = "feature";
  await writeFile(join(cwd, moved), "tree");
  const state = await read(true),
    layers = await gitLayers(scene, state);
  assert.equal(layers.pr.marks[0]?.kind, "renamed");
  assert.equal(layers.local.marks[0]?.path, moved);
  assert.equal(
    (await gitSource(scene, state, request(layers.local.marks[0]!))).text,
    "tree",
  );
  await command(cwd, "git", ["add", moved]);
  await command(cwd, "git", [
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "-m",
    "ahead",
  ]);
  await git("worktree", "remove", cwd);
  const updated = await read(),
    result = await gitLayers(scene, updated);
  assert.equal(
    (await gitSource(scene, updated, request(result.local.marks[0]!))).text,
    "tree",
  );
});
test("previous automatic preferences cannot queue analysis during Git updates", async (t) => {
  const { read, home, device, id } = await fixture(t);
  const dir = join(accountDir(home, device.credential), id);
  await mkdir(dir, { recursive: true });
  await savePrivate(join(dir, "status.json"), {
    repo: "example/booking",
    original: "main",
    settings: { mode: "automatic", events: ["linked"], agent: "codex" },
  });
  const state = await read(true);
  assert.equal(state.settings.mode, "manual");
  assert.equal(state.job, undefined);
});

test("missing PR commits use immutable GitHub metadata and only regular blobs", async (t) => {
  const { read, pull, base, scene } = await fixture(t);
  pull.headRefOid = "f".repeat(40);
  const state = await read(true);
  let calls = 0,
    mode = "100644";
  const sha = "b".repeat(40);
  const remote: Run = async (cwd, bin, args, raw) => {
    if (bin === "git") return command(cwd, bin, args, raw);
    const endpoint = args[1]!;
    const prefix = "repos/example/booking/";
    if (endpoint === prefix + "compare/" + base + "..." + pull.headRefOid) {
      calls++;
      return JSON.stringify({
        base,
        files: [
          { path, status: "modified" },
          { path: ".env", status: "added" },
        ],
      });
    }
    if (endpoint === prefix + "git/trees/" + pull.headRefOid + "?recursive=1")
      return JSON.stringify({ sha, path, mode, type: "blob", size: 5 });
    assert.equal(endpoint, prefix + "git/blobs/" + sha);
    return JSON.stringify({
      sha,
      encoding: "base64",
      content: Buffer.from("file\n").toString("base64"),
    });
  };
  const layers = await gitLayers(scene, state, remote);
  assert.ok(layers.local.error);
  assert.equal(layers.pr.total, 1);
  assert.equal(layers.pr.marks.length, 0);
  const req = request(layers.pr.related![0]!);
  assert.equal((await gitSource(scene, state, req, remote)).text, "file\n");
  assert.equal(calls, 1);
  mode = "120000";
  await assert.rejects(gitSource(scene, state, req, remote));
});

test("without a PR, Local follows HEAD in the diagram worktree after a branch switch", async (t) => {
  const { read, root, scene, git } = await fixture(t);
  await read();
  await git("switch", "-c", "feature");
  await writeFile(join(root, path), "edit");
  const state = await read();
  assert.equal(state.local.branch, "feature");
  const { local } = await gitLayers(scene, state);
  assert.equal(
    (await gitSource(scene, state, request(local.marks[0]!))).text,
    "edit",
  );
});

test("recreated staged deletion keeps both texts and never falls back to GitHub on a local read failure", async (t) => {
  const { root, git, scene, read } = await fixture(t);
  await git("rm", path);
  await writeFile(join(root, path), "replacement");
  const state = await read();
  const { local } = await gitLayers(scene, state);
  assert.equal(local.total, 1);
  assert.equal(local.marks[0]?.kind, "modified");
  const req = request(local.marks[0]!);
  assert.deepEqual(await gitSource(scene, state, req), {
    path,
    before: "base\n\n",
    text: "replacement",
    line: 1,
  });
  let contacted = false;
  const fault: Run = async (cwd, bin, args, raw) => {
    if (bin === "gh") {
      contacted = true;
      throw Error();
    }
    if (args.includes("ls-tree")) throw Error("simulated timeout");
    return command(cwd, bin, args, raw);
  };
  await assert.rejects(gitSource(scene, state, req, fault));
  assert.equal(contacted, false);
});

test("PR inventory and mapped changes use current owner handles, never local arbitrary paths", async (t) => {
  const { root, commit, pull, scene, read } = await fixture(t);
  const name = "newFeature.ts";
  await writeFile(join(root, name), "export const feature = true;\n");
  await writeFile(join(root, ".env"), "private\n");
  await writeFile(join(root, path), "changed\n");
  pull.headRefOid = await commit();
  const state = await read(true);
  const first = await gitLayers(scene, state);
  assert.equal(first.pr.other!.length, 1);
  const file = first.pr.other![0]!;
  assert.equal(file.path, name);
  assert.equal(
    (await gitSource(scene, state, request(file))).text,
    "export const feature = true;\n",
  );
  await assert.rejects(
    gitSource(scene, state, { ...request(file), layer: "local" }),
  );
  const link = {
    item: first.pr.marks[0]!.item,
    path: name,
    line: 1,
    impact: "direct" as const,
    uncertain: true,
  };
  state.mappingResult = {
    provider: "codex",
    strategy: "balanced",
    chunks: {},
    fingerprint: state.fingerprints.pr!,
    links: [link],
    duration: 100,
    recorded: 1,
    coverage: { files: 1, included: 1, lines: 1, sent: 1 },
  };
  assert.equal(
    (await gitLayers(scene, state)).pr.other![0]!.group,
    "uncertain",
  );
  link.uncertain = false;
  const layers = await gitLayers(scene, state);
  assert.equal(layers.pr.other!.length, 0);
  assert.ok(layers.pr.marks.some((m) => m.path === name && m.line === 1));
  await assert.rejects(gitSource(scene, state, request(file)));
  state.mappingResult.fingerprint = "outdated";
  assert.equal((await gitLayers(scene, state)).pr.other![0]!.group, "unmapped");
});

test("current reports supplement mappings, with mapped lines winning duplicates", async (t) => {
  const { root, commit, pull, scene, read } = await fixture(t);
  await writeFile(join(root, "first.ts"), "one\ntwo\n");
  await writeFile(join(root, "second.ts"), "three\n");
  pull.headRefOid = await commit();
  const state = await read(true);
  const item = "session-record",
    fingerprint = state.fingerprints.pr!;
  state.prReport = {
    layer: "pr",
    head: pull.headRefOid,
    fingerprint,
    stale: false,
    findings: [
      {
        item,
        status: "changed",
        observed: "changed",
        evidence: ["first.ts:1", "second.ts:1"],
      },
    ],
  };
  state.mappingResult = {
    provider: "codex",
    strategy: "balanced",
    chunks: {},
    fingerprint,
    links: [{ item, path: "first.ts", line: 2, uncertain: false }],
    duration: 100,
    recorded: 1,
    coverage: { files: 2, included: 2, lines: 3, sent: 3 },
  };
  const links = async () =>
    (await gitLayers(scene, state)).pr
      .related!.filter((m) => m.item === item)
      .map((m) => [m.path, m.line]);
  assert.deepEqual(await links(), [
    ["first.ts", 2],
    ["second.ts", 1],
  ]);
  state.mappingResult.links = [];
  assert.deepEqual(await links(), [
    ["first.ts", 1],
    ["second.ts", 1],
  ]);
  state.prReport.stale = true;
  assert.deepEqual(await links(), []);
});

test("a failed replacement and superseded completion cannot overwrite a successful mapping", async (t) => {
  const { root, commit, pull, read, inspect, device, id, scene, home } =
    await fixture(t);
  await writeFile(join(root, path), "changed\n");
  pull.headRefOid = await commit();
  const state = await read(true),
    fingerprint = state.fingerprints.pr!;
  const result = {
    provider: "codex" as const,
    strategy: "balanced" as const,
    chunks: {},
    fingerprint,
    links: [],
    duration: 100,
    recorded: 123,
    coverage: { files: 1, included: 1, lines: 1, sent: 1 },
  };
  const job = {
    id: "pending",
    version: 1,
    fingerprint,
    agent: "codex" as const,
    strategy: "deep" as const,
    reason: "manual" as const,
    status: "running" as const,
    progress: 0,
    total: 1,
    due: 0,
    quote: "test",
  };
  const file = join(accountDir(home, device.credential), id, "status.json");
  await savePrivate(file, {
    original: "main",
    repo: state.repo,
    pull,
    baseline: state.baseline,
    mappingResult: result,
    mappingJob: job,
  });
  const update = {
    id: job.id,
    progress: 0,
    total: 1,
    status: "failed" as const,
    error: "provider stopped",
  };
  await inspect(
    device,
    id,
    scene,
    { action: "implementation", mapUpdate: update },
    1,
  );
  assert.equal((await read()).mappingJob!.status, "failed");
  assert.deepEqual((await read()).mappingResult, result);
  await savePrivate(file, {
    original: "main",
    repo: state.repo,
    pull,
    baseline: state.baseline,
    mappingResult: result,
    mappingJob: { ...job, id: "newer" },
  });
  await assert.rejects(
    inspect(
      device,
      id,
      scene,
      {
        action: "implementation",
        mapUpdate: {
          ...update,
          status: "complete",
          result: { ...result, recorded: 999 },
        },
      },
      1,
    ),
    /superseded/,
  );
  const saved = await read();
  assert.equal(saved.mappingJob!.id, "newer");
  assert.deepEqual(saved.mappingResult, result);
});

test("PR highlights schema definitions, keeping queries and support code on demand", async (t) => {
  const { root, commit, pull, scene, read } = await fixture(t);
  const sql = "create.sql",
    query = "list.ts",
    spec = "list.test.ts",
    migration = "migrations/new.ts";
  await mkdir(join(root, "migrations"));
  for (const [file, code] of [
    [sql, "CREATE TABLE sessions (\nuser_id INT REFERENCES users(id));\n"],
    [query, "selectFrom('users');\n"],
    [spec, "test('lists sessions');\n"],
    [
      migration,
      "const TABLE = 'sessions_history';\nawait ensureTable(knex, TABLE, setup);\n",
    ],
    [path, "base\nnew second line\n"],
  ] as const)
    await writeFile(join(root, file), code);
  pull.headRefOid = await commit();
  const state = await read(true);
  function link(
    item: string,
    path: string,
    impact?: "direct" | "related",
    line = 1,
  ) {
    return { item, path, line, uncertain: false, impact };
  }
  const sessions = "sessions-table",
    users = "users-table";
  state.mappingResult = {
    provider: "codex",
    strategy: "balanced",
    chunks: {},
    fingerprint: state.fingerprints.pr!,
    duration: 10,
    recorded: 1,
    coverage: { files: 5, included: 5, lines: 7, sent: 7 },
    links: [
      link(sessions, sql, undefined, 2),
      link(users, sql, "direct", 2),
      link(users, query, "direct"),
      link("sessions-user", query, "direct"),
      link(sessions, spec, "direct"),
      link(sessions, migration),
      link("booking-record", query, "direct"),
      link("visitor-uuid", query, "related"),
    ],
  };
  const { pr } = await gitLayers(scene, state);
  const key = (m: GitMark) => [m.item, m.path, m.line].join("/");
  // Compare both classes as exact sets so both false positives and missed
  // links (including a citation elsewhere in the same file) fail the test.
  assert.deepEqual(pr.marks.map(key).sort(), [
    "booking-record/list.ts/1",
    "sessions-table/create.sql/1",
  ]);
  assert.deepEqual(
    pr.related!.map(key).sort(),
    [
      "users-table/create.sql/2",
      "users-table/list.ts/1",
      "sessions-user/list.ts/1",
      "sessions-table/list.test.ts/1",
      "sessions-table/migrations/new.ts/1",
      "visitor-uuid/list.ts/1",
      "session-record/" + path + "/1",
      "runs-session/" + path + "/9",
    ].sort(),
  );
  const usage = pr.related!.find((m) => m.item === users && m.path === query)!;
  assert.match(
    (await gitSource(scene, state, request(usage))).text,
    /selectFrom/,
  );
  assert.equal(pr.other!.length, 0);
  state.mappingResult.fingerprint = "stale";
  await assert.rejects(gitSource(scene, state, request(usage)));
});

test("table and field highlights require definition evidence even on the original line", async (t) => {
  const { root, commit, pull, scene, read } = await fixture(t);
  const schema = "api/db/schema.sql";
  await mkdir(join(root, "api/db"));
  const users = "CREATE TABLE users (\nid INT\n);\n";
  await writeFile(join(root, schema), users);
  pull.baseRefOid = await commit();
  await writeFile(
    join(root, schema),
    "CREATE TABLE public_bookings (\nid INT REFERENCES users(id)\n);\n" + users,
  );
  await writeFile(join(root, "list.sql"), "SELECT * FROM users;\n");
  pull.headRefOid = await commit();
  const state = await read(true);
  state.mappingResult = {
    provider: "codex",
    strategy: "balanced",
    chunks: {},
    fingerprint: state.fingerprints.pr!,
    duration: 1,
    recorded: 1,
    coverage: { files: 2, included: 2, lines: 4, sent: 4 },
    links: [
      {
        item: "users-table",
        path: "list.sql",
        line: 1,
        uncertain: false,
        impact: "direct",
      },
      {
        item: "bookings-table",
        path: schema,
        line: 1,
        uncertain: false,
        impact: "direct",
      },
    ],
  };
  const { pr } = await gitLayers(scene, state);
  assert.deepEqual(
    pr.marks.map((m) => m.item),
    ["bookings-table"],
  );
  assert.deepEqual(
    pr
      .related!.filter((m) => m.item === "users-table")
      .map((m) => m.path)
      .sort(),
    [schema, "list.sql"],
  );
  assert.ok(pr.related!.some((m) => m.item === "users-id"));
  await writeFile(join(root, schema), "CREATE TABLE users (\nid BIGINT\n);\n");
  pull.headRefOid = await commit();
  const updated = await gitLayers(scene, await read());
  assert.ok(updated.pr.marks.some((m) => m.item === "users-id"));
});

test("inserting a caller above a definition does not edit the original line", async (t) => {
  const { root, commit, pull, scene, read } = await fixture(t);
  await writeFile(join(root, path), "callSession();\nbase\n\n");
  pull.headRefOid = await commit();
  const state = await read(true);
  const before = await gitLayers(scene, state);
  assert.deepEqual(before.pr.marks, []);
  assert.ok(before.pr.related!.some((m) => m.item === "session-record"));
  state.mappingResult = {
    provider: "codex",
    strategy: "balanced",
    chunks: {},
    fingerprint: state.fingerprints.pr!,
    duration: 1,
    recorded: 1,
    coverage: { files: 1, included: 1, lines: 1, sent: 1 },
    links: [
      {
        item: "session-record",
        path,
        line: 1,
        uncertain: false,
        impact: "related",
      },
    ],
  };
  const { pr } = await gitLayers(scene, state);
  assert.deepEqual(pr.marks, []);
  assert.equal(
    pr.related!.filter((m) => m.item === "session-record").length,
    1,
  );
});

test("shared column names keep their migration owner and an inserted comment cannot edit a relation", async (t) => {
  const { root, commit, pull, scene, read } = await fixture(t);
  const schema = "api/db/schema.sql",
    migration = "migrations/new.ts";
  await mkdir(join(root, "api/db"));
  await mkdir(join(root, "migrations"));
  const start = "\n".repeat(21),
    reference = "FOREIGN KEY(user_id) REFERENCES users(id);\n";
  await writeFile(join(root, schema), start + reference);
  pull.baseRefOid = await commit();
  await writeFile(join(root, schema), start + "-- unrelated\n" + reference);
  await writeFile(
    join(root, migration),
    "const COLUMN = 'id';\nawait alterColumn('sessions', COLUMN);\n",
  );
  pull.headRefOid = await commit();
  const state = await read(true);
  state.mappingResult = {
    provider: "codex",
    strategy: "balanced",
    chunks: {},
    fingerprint: state.fingerprints.pr!,
    duration: 1,
    recorded: 1,
    coverage: { files: 2, included: 2, lines: 3, sent: 3 },
    links: ["users-id", "sessions-id"].map((item) => ({
      item,
      path: migration,
      line: 1,
      uncertain: false,
      impact: "direct" as const,
    })),
  };
  const { pr } = await gitLayers(scene, state);
  assert.deepEqual(
    pr.marks.map((m) => m.item),
    ["sessions-id"],
  );
  assert.ok(pr.related!.some((m) => m.item === "session-user"));
  assert.ok(
    pr.related!.some((m) => m.item === "users-id" && m.path === migration),
  );
});

test("offset edits preserve base identities and migrations can edit two owners of one column", async (t) => {
  const { root, commit, pull, scene, read } = await fixture(t);
  const migration = "migrations/new.ts",
    schema = "api/db/schema.sql";
  await mkdir(join(root, "api/db"));
  await mkdir(join(root, "migrations"));
  const text = Array.from({ length: 10 }, (_, i) => "line" + i + "\n").join("");
  const ddl =
    "\n".repeat(19) +
    "CREATE TABLE sessions (\nid INT,\nuser_id INT REFERENCES users(id)\n);\n";
  await writeFile(join(root, path), text);
  await writeFile(join(root, schema), ddl);
  pull.baseRefOid = await commit();
  await writeFile(
    join(root, path),
    "// caller\n" + text.replace("line7", "comment"),
  );
  await writeFile(
    join(root, schema),
    "-- new\n" + ddl.replace("id INT,", "id BIGINT,"),
  );
  await writeFile(
    join(root, migration),
    "const COLUMN = 'id';\nawait alterColumn('sessions', COLUMN);\nawait ensureColumn(\nknex,\n'users',\nCOLUMN, {});\n",
  );
  pull.headRefOid = await commit();
  const state = await read(true);
  state.mappingResult = {
    provider: "codex",
    strategy: "balanced",
    chunks: {},
    fingerprint: state.fingerprints.pr!,
    duration: 1,
    recorded: 1,
    coverage: { files: 3, included: 3, lines: 10, sent: 10 },
    links: ["users-id", "sessions-id"].map((item) => ({
      item,
      path: migration,
      line: 1,
      uncertain: false,
      impact: "direct" as const,
    })),
  };
  const { pr } = await gitLayers(scene, state);
  assert.deepEqual(
    pr.marks
      .filter((m) => m.path === migration)
      .map((m) => m.item)
      .sort(),
    ["sessions-id", "users-id"],
  );
  assert.equal(
    pr.marks.find((m) => m.path === schema && m.item === "sessions-id")?.line,
    22,
  );
  for (const id of ["session-user", "runs-session"]) {
    assert.ok(pr.related!.some((m) => m.item === id));
    assert.ok(!pr.marks.some((m) => m.item === id));
  }
  await writeFile(
    join(root, path),
    "// caller\n" + text.replace("line8", "actual edit"),
  );
  pull.headRefOid = await commit();
  const next = await gitLayers(scene, await read());
  assert.equal(next.pr.marks.find((m) => m.item === "runs-session")?.line, 10);
});

test("PR opens a feature's implementation before storage and keeps support diffs explicit", async (t) => {
  const { root, commit, pull, scene, read } = await fixture(t);
  const paths = [
    "reserve.sql",
    "api/src/authors.ts",
    "reserve_spec.rb",
    "guide.md",
    "checks.rs",
    "unlinked_test.go",
    "README",
  ];
  for (const file of paths)
    await writeFile(join(root, file), "line for " + file + "\n");
  pull.headRefOid = await commit();
  const state = await read(true);
  const item = "booking-record";
  const link = (path: string) => ({
    path,
    item,
    line: 1,
    impact: "direct" as const,
    uncertain: false,
  });
  state.mappingResult = {
    provider: "claude",
    strategy: "balanced",
    chunks: {},
    duration: 10,
    recorded: 1,
    coverage: { files: 7, included: 7, lines: 7, sent: 7 },
    fingerprint: state.fingerprints.pr!,
    links: [
      link("reserve.sql"),
      link("reserve_spec.rb"),
      link("guide.md"),
      { ...link("api/src/authors.ts"), purpose: "source" },
      { ...link("checks.rs"), purpose: "test" },
      { ...link("reserve_spec.rb"), item: "visitor-uuid" },
    ],
  };
  const { pr } = await gitLayers(scene, state);
  assert.deepEqual(
    pr.marks.map((m) => m.path),
    ["api/src/authors.ts", "reserve.sql"],
  );
  assert.deepEqual(
    pr.related!.filter((m) => m.item === item).map((m) => m.purpose),
    ["test", "documentation", "test"],
  );
  assert.deepEqual(pr.other!.map((m) => m.group).sort(), [
    "documentation",
    "test",
  ]);
  const spec = pr.related!.find((m) => m.item === "visitor-uuid")!;
  assert.equal(spec.purpose, "test");
  assert.match(
    (await gitSource(scene, state, request(spec))).text,
    /reserve_spec/,
  );
  state.mappingResult.fingerprint = "stale";
  await assert.rejects(gitSource(scene, state, request(spec)));
});

test("a test-only citation in a nested project stays closed with PR enabled", async (t) => {
  const { root, scene, read, pull, commit } = await fixture(t);
  const name = "api/checks.rs";
  await writeFile(join(root, name), "check();\n");
  pull.headRefOid = await commit();
  const state = await read(true);
  const feature = scene.plan.views
    .flatMap((v) => (v.form === "concept" ? v.nodes : []))
    .find((n) => n.id === "booking-record")!;
  feature.evidence = ["./checks.rs:1", "checks.rs:1"];
  state.mappingResult = {
    provider: "claude",
    strategy: "balanced",
    chunks: {},
    duration: 10,
    recorded: 1,
    coverage: { files: 1, included: 1, lines: 1, sent: 1 },
    fingerprint: state.fingerprints.pr!,
    links: [
      {
        item: feature.id,
        path: name,
        line: 1,
        impact: "related",
        purpose: "test",
        uncertain: false,
      },
    ],
  };
  const { pr } = await gitLayers({ ...scene, root: join(root, "api") }, state);
  const related = pr.related!.filter((m) => m.item === feature.id);
  assert.deepEqual(
    related.map((m) => m.citationIndexes),
    [[0, 1]],
  );
  assert.equal(firstFile(feature, true, related), -1);
  assert.equal(firstFile(feature, false, related), 0);
  assert.equal(
    firstFile(
      { evidence: [...feature.evidence, "actual.rs:2"] },
      true,
      related,
    ),
    2,
  );
  // A same-spelled repo path outside this subdirectory is a different file.
  feature.evidence = ["api/checks.rs:1"];
  const refreshed = await gitLayers(
    { ...scene, root: join(root, "api") },
    state,
  );
  const unrelated = refreshed.pr.related!.filter((m) => m.item === feature.id);
  assert.equal(unrelated.length, 1);
  assert.equal(firstFile(feature, true, unrelated), 0);
});

test("a Knex field opens the one verified declaration even when two links point at it", async (t) => {
  const { root, commit, pull, scene, read } = await fixture(t);
  const path = "migrations/add-user.ts";
  const text = [
    "const FIELDS = [",
    "  'user_id',",
    "];",
    "const OWNER = { column: 'user_id', parent: 'users' };",
    "await ensureTable(knex, 'sessions', FIELDS, (t) => {",
    "  bigIntForeignKey(t, OWNER.column, 'id', OWNER.parent);",
    "});",
  ].join("\n");
  await mkdir(join(root, "migrations"));
  await writeFile(join(root, path), text);
  pull.headRefOid = await commit();
  const state = await read(true);
  state.mappingResult = {
    provider: "codex",
    strategy: "balanced",
    chunks: {},
    fingerprint: state.fingerprints.pr!,
    duration: 1,
    recorded: 1,
    coverage: { files: 1, included: 1, lines: 7, sent: 7 },
    links: [2, 4].map((line) => ({
      item: "sessions-user",
      path,
      line,
      uncertain: false,
      impact: "direct" as const,
    })),
  };
  const { pr } = await gitLayers(scene, state);
  assert.deepEqual(
    pr.marks.map((m) => [m.item, m.line]),
    [["sessions-user", 4]],
  );
  const source = await gitSource(scene, state, request(pr.marks[0]!));
  assert.equal(source.text, text);
  assert.equal(source.line, 4);
});

test("suggest by task after merge, preserve legacy links and isolate same-path PR diffs", async (t) => {
  const { scene, device, id, read, inspect, recent, pull, root, commit, home } =
    await fixture(t);
  scene.plan.title = "BOOK-17 · Session";
  const pathState = join(
    accountDir(home, device.credential),
    id,
    "status.json",
  );
  await read();
  // Reproduce a single saved link from before multiple PRs were supported.
  await savePrivate(pathState, {
    repo: "example/booking",
    original: "book-19",
    baseline: 1,
    pull: {
      ...pull,
      title: "BOOK-19 · unrelated",
      headRefName: "book-19",
      state: "MERGED",
    },
  });
  await writeFile(join(root, path), "first edit\n");
  const one = await commit();
  await writeFile(join(root, path), "second edit\n");
  const two = await commit();
  const merged = {
    ...pull,
    number: 2,
    title: "[BOOK-17] first",
    headRefName: "deleted",
    headRefOid: one,
    state: "MERGED",
  };
  recent.push(
    { ...merged, number: 1, title: "BOOK-19", headRefName: "book-19" },
    merged,
    {
      ...merged,
      number: 3,
      title: "Follow up",
      headRefName: "fix/book-17-step",
      headRefOid: two,
      baseRefOid: one,
    },
    { ...merged, number: 4, title: "BOOK-170" },
    { ...merged, number: 5, isCrossRepository: true },
    { ...merged, number: 6, state: "CLOSED" },
    { ...merged, number: 7, title: "BOOK-19", headRefName: "book-17" },
  );
  const act = async (input: Omit<Parameters<typeof inspect>[3], "action">) =>
    (await inspect(
      device,
      id,
      scene,
      { action: "implementation", ...input },
      1,
    ))!;
  const legacy = await read();
  assert.equal(legacy.pull?.number, 1);
  assert.match(legacy.linked[0]!.conflict!, /BOOK-17/);
  assert.deepEqual(
    legacy.candidates.map((p) => p.number),
    [2, 3],
  );
  await act({ dismiss: 3 });
  assert.deepEqual(
    (await read()).candidates.map((p) => p.number),
    [2],
  );
  await act({ remove: 1 });
  await act({ link: { pr: "https://github.com/example/booking/pull/2" } });
  await act({ link: { pr: "#3" } });
  const state = await act({ link: { pr: "3" } });
  assert.deepEqual(
    state.linked.map((p) => p.number),
    [3, 2],
  );
  assert.equal(state.candidates.length, 0);
  const layers = await gitLayers(scene, state);
  const second = layers.pr.marks[0]!,
    first = layers.additional![0]!.marks[0]!;
  assert.equal(first.prNumber, 2);
  assert.equal(second.prNumber, 3);
  assert.equal(first.path, second.path);
  assert.equal(
    (await gitSource(scene, state, request(first))).text,
    "first edit\n",
  );
  assert.equal(
    (await gitSource(scene, state, request(second))).text,
    "second edit\n",
  );
  const switched = await act({ primary: 2 });
  assert.equal(switched.pull?.number, 2);
  assert.equal(
    (await gitSource(scene, switched, request(second))).before,
    "first edit\n",
  );
  await act({ remove: 3 });
  const after = await read();
  assert.deepEqual(
    after.linked.map((p) => p.number),
    [2],
  );
  assert.equal(after.candidates.length, 0);
  await assert.rejects(gitSource(scene, after, request(second)));
  assert.equal(
    (await gitSource(scene, after, request(first))).text,
    "first edit\n",
  );
  await assert.rejects(
    act({ link: { pr: "https://github.com/example/other/pull/2" } }),
  );
});

test("explicit refresh of a legacy unlinked diagram uses the latest hosted task", async (t) => {
  const { device, home, id, scene, inspect, read, recent, pull } =
    await fixture(t);
  scene.plan.title = "BOOK-19";
  recent.push(
    { ...pull, title: "[BOOK-19] old" },
    { ...pull, number: 2, title: "BOOK-17 new" },
  );
  await read();
  await savePrivate(
    join(accountDir(home, device.credential), id, "status.json"),
    { repo: "example/booking", original: "main", disabled: true },
  );
  const before = await read();
  assert.equal(before.pull, undefined);
  assert.deepEqual(
    before.candidates.map((p) => p.number),
    [1],
  );
  await inspect(
    device,
    id,
    scene,
    { action: "implementation", link: { pr: "1" } },
    1,
  );
  const hosted = {
    ...device,
    revision: async () => ({
      count: 2,
      number: 2,
      updatedAt: "2",
      content: snapshot(
        await placePlan({
          ...scene,
          plan: { ...scene.plan, title: "BOOK-17" },
        }),
      ),
    }),
  } as Device;
  const changed = await inspect(
    hosted,
    id,
    scene,
    { action: "implementation" },
    2,
  );
  assert.match(changed!.linked[0]!.conflict!, /BOOK-17/);
  assert.deepEqual(
    changed!.candidates.map((p) => p.number),
    [2],
  );
});

test("a failed secondary refresh cannot block an estimate for the healthy primary", async (t) => {
  const { device, id, scene, inspect, recent, pull, root, commit, read } =
    await fixture(t);
  await writeFile(join(root, path), "const example = true;\n");
  const three = { ...pull, number: 3, headRefOid: await commit() };
  const two = { ...three, number: 2 };
  recent.push(two, three);
  for (const pr of ["2", "3"])
    await inspect(
      device,
      id,
      scene,
      { action: "implementation", link: { pr } },
      1,
    );
  const cached = (await gitLayers(scene, await read())).additional![0]!
    .marks[0]!;
  recent.shift();
  const state = await inspect(
    device,
    id,
    scene,
    {
      action: "implementation",
      refresh: true,
      mapping: { kind: "estimate", provider: "codex", strategy: "balanced" },
    },
    1,
  );
  assert.ok(state?.estimate);
  assert.equal(state.error, undefined);
  assert.match(state.linked[1]!.refreshError!, /#2/);
  const layers = await gitLayers(scene, state);
  assert.equal(layers.pr.total, 1);
  assert.equal(layers.additional![0]!.marks.length, 0);
  assert.match(layers.additional![0]!.error!, /#2/);
  const promoted = (await inspect(
    device,
    id,
    scene,
    { action: "implementation", primary: 2 },
    1,
  ))!;
  const unavailable = await gitLayers(scene, promoted);
  assert.match(unavailable.pr.error!, /#2/);
  assert.equal(unavailable.pr.marks.length, 0);
  assert.equal(unavailable.additional![0]!.marks[0]!.prNumber, 3);
  await assert.rejects(gitSource(scene, promoted, request(cached)));
  recent.push(two);
  const recovered = await read();
  assert.equal(recovered.linked[0]!.refreshError, undefined);
  assert.equal((await gitLayers(scene, recovered)).pr.marks[0]!.prNumber, 2);
});

test("confirm only the current task correction and keep other links intact", async (t) => {
  const { device, id, scene, inspect, recent, pull, read } = await fixture(t);
  scene.plan.title = "BOOK-17 · Sessions";
  pull.title = "BOOK-19 · Another task";
  const act = async (input: Omit<Parameters<typeof inspect>[3], "action">) =>
    (await inspect(
      device,
      id,
      scene,
      { action: "implementation", version: 1, ...input },
      1,
    ))!;
  await read(true);
  const match = {
    ...pull,
    number: 3,
    title: "[BOOK-17] Main",
    state: "MERGED",
  };
  recent.push(
    { ...match, number: 2, title: "Follow up", headRefName: "book-17" },
    match,
  );
  const original = (await read()).correction!;
  assert.deepEqual(original.remove, [1]);
  assert.deepEqual(original.add, [3, 2]);
  assert.equal(original.primary, 3);
  assert.equal((await act({})).pull?.number, 1);
  await assert.rejects(
    act({ correct: original.token, remove: 1 }),
    /one PR action/,
  );
  // A fresh query no longer finds a suggestion. No part of the action commits.
  recent.pop();
  await assert.rejects(act({ correct: original.token }), /expired/);
  assert.deepEqual(
    (await act({})).linked.map((p) => p.number),
    [1],
  );
  recent.push(match);
  const single = await act({ link: { pr: "3" } });
  assert.equal(single.correction?.primary, 3);
  await assert.rejects(act({ correct: original.token }), /expired/);
  const result = await act({ correct: single.correction!.token });
  assert.deepEqual(
    result.linked.map((p) => p.number),
    [3, 2],
  );
  assert.equal(result.correction, undefined);
  assert.equal(result.candidates.length, 0);
  assert.equal(result.mappingJob, undefined);
  await assert.rejects(act({ correct: single.correction!.token }), /expired/);
});

test("rank matching titles ahead of secondary branch hints without replacing a matching primary", async (t) => {
  const { device, id, scene, inspect, recent, pull, read } = await fixture(t);
  scene.plan.title = "BOOK-17";
  pull.title = "BOOK-19";
  recent.push(
    { ...pull, number: 50, title: "Follow up", headRefName: "book-17" },
    { ...pull, number: 43, title: "BOOK-17 implementation" },
  );
  const act = async (input: Omit<Parameters<typeof inspect>[3], "action">) =>
    (await inspect(
      device,
      id,
      scene,
      { action: "implementation", version: 1, ...input },
      1,
    ))!;
  await read(true);
  await read();
  const matching = await act({ link: { pr: "50" } });
  assert.equal(matching.correction?.primary, 50);
  const conflict = await act({ primary: 1 });
  assert.equal(conflict.correction?.primary, 43);
  const fixed = await act({ correct: conflict.correction!.token });
  assert.deepEqual(
    fixed.linked.map((p) => p.number),
    [43, 50],
  );
});

test("new migrations link proposed fields by both loop bindings, without a mapping job", async (t) => {
  const { root, commit, pull, scene, read } = await fixture(t);
  const migration = "api/migrations/add.ts";
  await mkdir(join(root, "api/migrations"));
  const source = `export async function up(knex) {
  for (const target of ["sessions", "public_bookings"]) {
    for (const key of ["visitor_uuid", "is_public"]) {
      await ensureColumn(
        knex, target, key, {}, (t) => t.string(key)
      );
    }
  }
}
export async function down(knex) {
  await ensureColumn(knex, "public_bookings", "ip", {});
}
`;
  await writeFile(join(root, migration), source);
  pull.headRefOid = await commit();
  const view = scene.plan.views.find((v) => v.form === "entities")!;
  const fields = view.tables[0]!.fields.slice(-2);
  for (const [i, table] of view.tables.slice(1, 3).entries())
    table.fields.push(...fields.map((f) => ({ ...f, id: f.id + "-" + i })));
  const state = await read(true);
  const { pr, local } = await gitLayers(scene, state);
  assert.deepEqual(pr.marks.map((m) => m.item).sort(), [
    "sessions-public",
    "sessions-public-0",
    "sessions-visitor",
    "sessions-visitor-0",
  ]);
  assert.ok(pr.marks.every((m) => m.line === 3 && m.path === migration));
  assert.equal(local.marks.length, 0);
  assert.equal(pr.total, 1);
  const handle = request(pr.marks[0]!);
  assert.equal((await gitSource(scene, state, handle)).text, source);
  await writeFile(
    join(root, migration),
    source.replace('of ["sessions", "public_bookings"]', "of getTables()"),
  );
  pull.headRefOid = await commit();
  const next = await read();
  assert.deepEqual((await gitLayers(scene, next)).pr.marks, []);
  await assert.rejects(gitSource(scene, next, handle));
});

test("consolidated exports open first, keep deletions and reject ambiguous targets", async (t) => {
  const { root, commit, pull, scene, read } = await fixture(t);
  const combined = "api/src/models/combined.ts";
  await writeFile(
    join(root, path),
    "export function session() { return 1; }\n",
  );
  await writeFile(join(root, other), "export function agent() { return 2; }\n");
  pull.baseRefOid = await commit();
  await rm(join(root, path));
  await rm(join(root, other));
  const source =
    "const make = () => () => 3;\nexport const agent = make();\nexport const session = make();\n";
  await writeFile(join(root, combined), source);
  await writeFile(join(root, "api/src/models/example.test.ts"), source);
  await writeFile(join(root, "api/src/other.ts"), source);
  pull.headRefOid = await commit();
  const state = await read(true);
  const { pr } = await gitLayers(scene, state);
  const choices = pr.marks.filter((m) => m.item === "session-record");
  assert.deepEqual(
    choices.map((m) => [m.path, m.line]),
    [
      [combined, 3],
      [path, 1],
    ],
  );
  assert.equal(pr.marks.find((m) => m.item === "agent-record")?.line, 2);
  assert.equal(
    (await gitSource(scene, state, request(choices[0]!))).text,
    source,
  );
  assert.match(
    (await gitSource(scene, state, request(choices[1]!))).before,
    /function session/,
  );
  await writeFile(join(root, "api/src/models/duplicate.ts"), source);
  pull.headRefOid = await commit();
  const next = await gitLayers(scene, await read());
  assert.ok(next.pr.marks.every((m) => m.kind === "deleted"));
});

test("automatic migration links respect project boundaries, scopes and support files", async (t) => {
  const { root, commit, pull, scene, read } = await fixture(t);
  for (const folder of [
    "api/migrations",
    "api/test/migrations",
    "other/migrations",
  ]) {
    await mkdir(join(root, folder), { recursive: true });
    const body =
      folder === "api/migrations"
        ? `
      // await addColumn("public_bookings", "ip");
      for (const key of ["public_bookings"]) {
        for (const key of ["ip"]) {
          await addColumn(key, key);
        }
      }
      await updateColumn("public_bookings", "ip");
      await addColumn("sessions", "is_public");
    `
        : 'await addColumn("public_bookings", "ip");';
    await writeFile(
      join(root, folder, "new.ts"),
      "export const up = async () => {" + body + "};\n",
    );
  }
  pull.headRefOid = await commit();
  const state = await read(true);
  const { pr } = await gitLayers({ ...scene, root: join(root, "api") }, state);
  assert.deepEqual(
    pr.marks.map((m) => [m.item, m.path]),
    [["sessions-public", "api/migrations/new.ts"]],
  );
  assert.equal(pr.total, 2);
});

test("migration setup statements preserve loop evidence across module formats", async (t) => {
  const { root, commit, pull, scene, read } = await fixture(t);
  await mkdir(join(root, "migrations"));
  const body = `{
    const options = {};
    for (const target of ["sessions"]) {
      for (const field of ["is_public"]) {
        await ensureColumn(knex, target, field, options);
      }
    }
  }`;
  for (const [index, entry] of [
    "export async function up(knex)",
    "exports.up = async (knex) =>",
    "module.exports.up = async function(knex)",
    "module.exports.down = async function(knex)",
  ].entries())
    await writeFile(join(root, "migrations", index + ".js"), entry + body);
  pull.headRefOid = await commit();
  const { pr } = await gitLayers(scene, await read(true));
  assert.deepEqual(
    pr.marks.map((m) => [m.item, m.path, m.line]),
    [0, 1, 2].map((i) => ["sessions-public", "migrations/" + i + ".js", 4]),
  );
});

test("a replacement follows a named export independently of filename and checks export lists", async (t) => {
  const { root, commit, pull, scene, read } = await fixture(t);
  const newPath = "api/src/models/combined.ts";
  await writeFile(
    join(root, path),
    "export function getSession() { return 1; }\n",
  );
  pull.baseRefOid = await commit();
  await rm(join(root, path));
  await writeFile(join(root, newPath), "export const getSession = () => 2;\n");
  pull.headRefOid = await commit();
  const matches = async (first = false) =>
    (await gitLayers(scene, await read(first))).pr.marks
      .filter((m) => m.item === "session-record")
      .map((m) => m.path);
  assert.deepEqual(await matches(true), [newPath, path]);
  const second = "api/src/models/second.ts";
  await writeFile(
    join(root, second),
    "function lookup() { return 3; }\nexport { lookup as getSession };\n",
  );
  pull.headRefOid = await commit();
  assert.deepEqual(await matches(), [path]);
  await rm(join(root, newPath));
  pull.headRefOid = await commit();
  assert.deepEqual(await matches(), [second, path]);
});

test("CommonJS object exports count when choosing a unique implementation", async (t) => {
  const { root, commit, pull, scene, read } = await fixture(t);
  await writeFile(
    join(root, path),
    "export function getSession() { return 0; }\n",
  );
  pull.baseRefOid = await commit();
  await rm(join(root, path));
  const combined = "api/src/models/combined.ts";
  const second = "api/src/models/second.cjs";
  await writeFile(join(root, combined), "export const getSession = () => 2;\n");
  await writeFile(
    join(root, second),
    "function getSession() { return 3; }\nmodule.exports = { getSession };\n",
  );
  pull.headRefOid = await commit();
  const matches = async (first = false) =>
    (await gitLayers(scene, await read(first))).pr.marks
      .filter((m) => m.item === "session-record")
      .map((m) => m.path);
  assert.deepEqual(await matches(true), [path]);
  await rm(join(root, combined));
  pull.headRefOid = await commit();
  assert.deepEqual(await matches(), [second, path]);
  for (const property of [
    "getSession: () => 1",
    "getSession() { return 1; }",
  ]) {
    await writeFile(
      join(root, second),
      "module.exports = { " + property + " };\n",
    );
    pull.headRefOid = await commit();
    assert.deepEqual(await matches(), [second, path]);
  }
});

test("stack order is exact and unambiguous, even with shared roots", async () => {
  const { stacks, diagramTopics } = await import("../src/cloud/stacks.ts");
  const { keys } = await import("../src/cloud/pullLinks.ts");
  const { selectedPRs } = await import("../src/cloud/mappingSchema.ts");
  const chain = [1, 2, 3].map((number) => ({
    number,
    title: "Update",
    state: "OPEN" as const,
    headRefName: "b" + number,
    baseRefName: "b" + (number - 1),
    headRefOid: String(number).repeat(40),
    baseRefOid: String(number - 1).repeat(40),
    isCrossRepository: false,
  }));
  const [a, b, c] = [chain[0]!, chain[1]!, chain[2]!];
  assert.deepEqual(stacks([c, a, b]), [[1, 2, 3]]);
  assert.deepEqual(
    stacks([a, b, c, { ...b, number: 4, headRefName: "next" }]),
    [
      [1, 2, 3],
      [1, 4],
    ],
  );
  for (const change of [
    { state: "MERGED" as const },
    { isCrossRepository: true },
    { refreshError: "fail" },
    { headRefOid: "f".repeat(40) },
    { headRefName: "unrelated" },
  ])
    assert.deepEqual(stacks([{ ...a, ...change }, b]), []);
  assert.deepEqual(stacks([a, b, { ...a, number: 4 }]), []);
  assert.deepEqual(
    stacks([
      { ...a, baseRefName: b.headRefName, baseRefOid: b.headRefOid },
      b,
      c,
    ]),
    [],
  );
  assert.deepEqual(
    [
      ...keys(
        diagramTopics({
          id: "BOOK-8",
          views: [
            { question: "BOOK-1?", label: "book-2", evidence: ["BOOK-7"] },
          ],
        }),
      ),
    ],
    ["BOOK-1", "BOOK-2"],
  );
  assert.equal(selectedPRs.safeParse([1, 2, 1]).success, false);
});

test("group mapping binds every selected range and publishes only complete results", async (t) => {
  const { monitor } = await import("../src/cloud/monitor.ts");
  const { root, home, commit, pull, recent, scene, device, inspect, id } =
    await fixture(t);
  scene.plan.title = "BOOK-1";
  scene.plan.views[0]!.question = "BOOK-2 and BOOK-3?";
  device.verifyOwnership = async () => 1;
  await writeFile(join(root, path), "first change\n");
  const first = {
    ...pull,
    headRefName: "book-2",
    title: "BOOK-2",
    headRefOid: await commit(),
  };
  await writeFile(join(root, path), "second change\n");
  const second = {
    ...pull,
    number: 2,
    headRefName: "book-3",
    title: "BOOK-3",
    baseRefName: first.headRefName,
    baseRefOid: first.headRefOid,
    headRefOid: await commit(),
  };
  recent.push(first, second, {
    ...pull,
    number: 3,
    title: "Tools for BOOK-1",
    state: "MERGED",
  });
  const check = async (
    extra: Partial<import("../src/cloud/tracking.ts").TrackingInput> = {},
  ) =>
    (await inspect(
      device,
      id,
      scene,
      { action: "implementation", refresh: true, ...extra },
      1,
    ))!;
  assert.deepEqual(
    (await check()).candidates.map((p) => p.number),
    [1, 2, 3],
  );
  for (const pr of ["2", "1", "3"]) await check({ link: { pr } });
  const scope = {
    provider: "codex" as const,
    strategy: "balanced" as const,
    prs: [1, 2],
  };
  const before = await check({ mapping: { ...scope, kind: "estimate" } });
  assert.deepEqual(before.stacks, [[1, 2]]);
  assert.ok(before.linked.every((p) => !p.conflict));
  assert.equal(before.correction, undefined);
  assert.equal(before.estimate!.batches, 2);
  assert.equal(before.mappingJob, undefined);
  const start = {
    ...scope,
    kind: "start" as const,
    quote: before.estimate!.quote,
  };
  await assert.rejects(
    check({ mapping: { ...start, prs: [2] } }),
    /Estimate expired/,
  );
  await assert.rejects(
    check({ mapping: { ...start, prs: [1, 4] } }),
    /Refresh GitHub/,
  );
  const queued = (await check({ mapping: start })).mappingJob!;
  assert.equal((await check({ mapping: start })).mappingJob!.id, queued.id);
  assert.equal(
    (await check({ mapping: { kind: "cancel", job: queued.id } })).mappingJob!
      .status,
    "cancelled",
  );
  await assert.rejects(check({ mapping: start }), /Estimate expired/);
  const renew = async () => {
    const estimate = (await check({ mapping: { ...scope, kind: "estimate" } }))
      .estimate!;
    start.quote = estimate.quote;
    return (await check({ mapping: start })).mappingJob!;
  };
  await renew();
  const original = second.headRefOid;
  await writeFile(join(root, path), "moved\n");
  second.headRefOid = await commit();
  assert.equal((await check()).mappingJob!.status, "cancelled");
  await assert.rejects(check({ mapping: start }), /Estimate expired/);
  second.headRefOid = original;
  const job = await renew();
  let calls = 0;
  const worker = monitor({
    home,
    inspect,
    mappingOnly: true,
    recover: async () => scene,
    vault: { read: async () => device.credential, save: async () => {} },
    authorize: async () => device,
    mapper: async () => {
      calls++;
      return { links: [], tokens: 20 };
    },
  });
  t.after(() => worker.close());
  const wait = async () => {
    for (let i = 0; i < 120; i++) {
      await worker.tick();
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (!worker.busy()) break;
    }
    return check();
  };
  const done = await wait();
  assert.equal(done.mappingJob!.status, "complete", done.mappingJob!.error);
  assert.equal(done.mappingJob!.tokens, 40);
  assert.equal(calls, 2);
  assert.equal(done.pull?.number, 3);
  assert.equal(done.mappingResult, undefined);
  assert.ok(
    done.secondary!.every(
      (s) => s.mappingResult?.fingerprint === s.fingerprint,
    ),
  );
  assert.equal((await check({ mapping: start })).mappingJob!.id, job.id);
  await assert.rejects(
    check({
      mapUpdate: {
        id: job.id,
        status: "complete",
        progress: 2,
        total: 2,
        results: [],
      },
    }),
    /superseded/,
  );
  worker.close();
  const alt = { ...scope, strategy: "deep" as const };
  const next = await check({ mapping: { ...alt, kind: "estimate" } });
  const retry = await check({
    mapping: { ...alt, kind: "start", quote: next.estimate!.quote },
  });
  await check({
    mapUpdate: {
      id: retry.mappingJob!.id,
      status: "failed",
      progress: 1,
      total: 2,
    },
  });
  assert.deepEqual((await check()).secondary, done.secondary);
  await assert.rejects(
    check({ mapping: { ...alt, kind: "start", quote: next.estimate!.quote } }),
    /Estimate expired/,
  );
  assert.equal((await check()).mappingJob!.status, "failed");
  const restored = await renew();
  const results = scope.prs.map(
    (number) =>
      done.secondary!.find((s) => s.pull.number === number)!.mappingResult!,
  );
  await check({
    mapUpdate: {
      id: restored.id,
      status: "complete",
      total: 2,
      progress: 2,
      results,
    },
  });
  await check({ remove: 2 });
  const relinked = await check({ link: { pr: "2" } });
  assert.equal(relinked.mappingResult, undefined);
  assert.equal(relinked.groupCurrent, false);
  await assert.rejects(check({ mapping: start }), /Estimate expired/);
  assert.equal((await renew()).status, "queued");
});

test("Link all commits only the displayed suggestions and keeps existing links and primary", async (t) => {
  const { scene, pull, recent, inspect, device, id, read } = await fixture(t);
  scene.plan.title = "BOOK-17 · Sessions and BOOK-18 · Capacity";
  pull.title = "BOOK-19 · Original";
  await read(true);
  const act = async (input: Omit<Parameters<typeof inspect>[3], "action">) =>
    (await inspect(
      device,
      id,
      scene,
      { action: "implementation", version: 1, ...input },
      1,
    ))!;
  const match = { ...pull, number: 2, title: "BOOK-17 · Sessions" };
  recent.push(
    match,
    { ...match, number: 3, title: "BOOK-18 · Capacity", state: "MERGED" },
    { ...match, number: 4, isCrossRepository: true },
    { ...match, number: 5, state: "CLOSED" },
    { ...match, number: 6, title: "BOOK-20 · Other" },
    { ...match, number: 7 },
  );
  await read();
  const before = await act({ dismiss: 7 });
  const linkAll = before.linkAllToken!;
  assert.ok(linkAll);
  assert.deepEqual(
    before.candidates.map((p) => p.number),
    [2, 3],
  );
  await assert.rejects(act({ linkAll, primary: 1 }), /one PR action/);
  await assert.rejects(act({ linkAll, remove: 1 }), /one PR action/);
  await assert.rejects(act({ linkAll, version: 0 }), /expired/);
  await assert.rejects(act({ linkAll: "0".repeat(64) }), /expired/);
  const extra = { ...match, number: 8 };
  recent.push(extra);
  await assert.rejects(act({ linkAll }), /expired/);
  recent.pop();
  match.headRefOid = "a".repeat(40);
  await assert.rejects(act({ linkAll }), /expired/);
  match.headRefOid = pull.headRefOid;
  assert.deepEqual(
    (await act({})).linked.map((p) => p.number),
    [1],
  );
  const after = await act({ linkAll });
  assert.deepEqual(
    after.linked.map((p) => p.number),
    [1, 2, 3],
  );
  assert.equal(after.pull?.number, 1);
  assert.equal(after.baseline, before.baseline);
  assert.equal(after.fingerprints.pr, before.fingerprints.pr);
  assert.equal(after.candidates.length, 0);
  assert.equal(after.linkAllToken, undefined);
  assert.equal(after.mappingJob, undefined);
  assert.equal(after.job, undefined);
  await assert.rejects(act({ linkAll }), /expired/);
  assert.deepEqual(
    (await read()).linked.map((p) => p.number),
    [1, 2, 3],
  );
});

test("Link all needs two suggestions and picks the first only when no PR is linked", async (t) => {
  const { scene, pull, recent, inspect, device, id, read } = await fixture(t);
  scene.plan.title = "BOOK-17 · Reservation";
  const match = { ...pull, title: "BOOK-17 · Slots" };
  recent.push({ ...match, number: 8 });
  assert.equal((await read()).linkAllToken, undefined);
  recent.push({ ...match, number: 3 });
  const linkAll = (await read()).linkAllToken!;
  assert.ok(linkAll);
  const input = { action: "implementation", version: 1, linkAll } as const;
  // A discovery failure cannot authorize the previous list.
  recent.push({ ...match, number: 0 });
  await assert.rejects(inspect(device, id, scene, input, 1), /expired/);
  recent.pop();
  assert.equal((await read()).linked.length, 0);
  const result = await Promise.allSettled([
    inspect(device, id, scene, input, 1),
    inspect(device, id, scene, input, 1),
  ]);
  assert.equal(result.filter((r) => r.status === "fulfilled").length, 1);
  const after = await read();
  assert.deepEqual(
    after.linked.map((p) => p.number),
    [8, 3],
  );
  assert.equal(after.pull?.number, 8);
  assert.equal(after.baseline, 1);
});

test("Link all rejects a task revision published during discovery", async (t) => {
  const { scene, device, id, pull, home, recent, read } = await fixture(t);
  scene.plan.title = "BOOK-17 · Sessions";
  for (const number of [2, 3])
    recent.push({ ...pull, number, title: "BOOK-17 · Slots" });
  const linkAll = (await read()).linkAllToken!;
  let revision = 1;
  const changing = { ...device, verifyOwnership: async () => revision };
  const inspect = tracker(home, async (cwd, bin, args, raw) => {
    if (bin === "git") return command(cwd, bin, args, raw);
    assert.equal(args[1], "list");
    revision = 2;
    return JSON.stringify(recent);
  });
  await assert.rejects(
    inspect(
      changing,
      id,
      scene,
      { action: "implementation", version: 1, linkAll },
      1,
    ),
    /expired/,
  );
  assert.equal(revision, 2);
  assert.equal((await read()).linked.length, 0);
});
