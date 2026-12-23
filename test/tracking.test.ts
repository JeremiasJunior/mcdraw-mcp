import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  command,
  parseLink,
  repository,
  tracker,
} from "../src/cloud/tracking.ts";
import { planScene, placePlan } from "../src/plan/scene.ts";
import { parsePlan } from "../src/plan/schema.ts";
import { storagePlan } from "./planFixture.ts";
import { snapshot } from "../src/cloud/snapshot.ts";
import type { Device } from "../src/cloud/firebase.ts";

test("manual input stays within the GitHub origin", () => {
  for (const url of [
    "https://github.com/team/repo.git",
    "git@github.com:team/repo.git",
  ])
    assert.equal(repository(url), "team/repo");
  for (const value of ["https://github.com/team/repo/pull/296", "#296", "296"])
    assert.equal(parseLink(value, "team/repo"), "296");
  for (const value of [
    "--repo foo",
    "https://github.com/other/repo/pull/296",
    "296;pwd",
    "-1",
    "https://github.com.evil/team/repo/pull/296",
  ])
    assert.throws(() => parseLink(value, "team/repo"));
});

test("automatic discovery, manual PR, worktree state, stale analysis and unlink", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "mcdraw-git-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, "main"),
    other = join(home, "space in path");
  await mkdir(root);
  const git = (...args: string[]) => command(root, "git", args);
  await git("init", "-b", "main");
  await git("remote", "add", "origin", "git@github.com:team/repo.git");
  await writeFile(join(root, "item"), "first");
  await git("add", "item");
  await git(
    "-c",
    "user.email=test@example.org",
    "-c",
    "user.name=test",
    "commit",
    "-m",
    "first",
  );
  const head = await git("rev-parse", "HEAD");
  await git("worktree", "add", "-b", "other", other);
  const scene = planScene({
    plan: parsePlan({ ...storagePlan, title: "BOOK-17 · Session" }),
    project: "test",
    root,
    updatedAt: "1",
  });
  const content = snapshot(await placePlan(scene));
  const device = {
    credential: { id: "device", owner: "alice" },
    revision: async () => ({ content }),
  } as unknown as Device;
  const pr = {
    number: 1,
    title: "[BOOK-17] Change",
    headRefName: "main",
    baseRefOid: head,
    headRefOid: head,
    state: "OPEN",
    isCrossRepository: false,
  };
  let offline = false;
  const inspect = tracker(home, async (cwd, bin, args) => {
    if (bin === "git") return command(cwd, bin, args);
    if (offline) throw Error();
    return JSON.stringify(
      args[1] === "list" ? [pr] : { ...pr, number: 2, headRefName: "other" },
    );
  });
  const action = "implementation" as const;
  const initial = await inspect(device, "demo", scene, { action }, 2);
  assert.equal(initial?.pull, undefined);
  assert.deepEqual(
    initial?.candidates.map((p) => p.number),
    [1],
  );
  assert.equal(initial?.candidates[0]?.reason, "BOOK-17 in title");
  const link = await inspect(
    device,
    "demo",
    scene,
    { action, link: { pr: "#2", baseline: 1 } },
    2,
  );
  assert.equal(link?.local.branch, "other");
  assert.equal(link?.local.worktree, "space in path");
  assert.equal(link?.baseline, 1);
  assert.equal(await git("branch", "--show-current"), "main");
  const analysis = {
    layer: "local" as const,
    fingerprint: link!.fingerprints.local!,
    findings: [
      {
        item: "session-record",
        status: "changed" as const,
        observed: "review",
        evidence: ["item:1"],
      },
    ],
  };
  const saved = await inspect(device, "demo", scene, { action, analysis }, 2);
  assert.equal(saved?.localReport?.stale, false);
  await writeFile(join(other, "item"), "staged");
  await command(other, "git", ["add", "item"]);
  await writeFile(join(other, "item"), "edited");
  await writeFile(join(other, "another"), "new");
  const changed = await inspect(device, "demo", scene, { action }, 2);
  assert.equal(changed?.localReport?.stale, true);
  assert.ok(changed && !changed.local.missing);
  assert.deepEqual(
    [changed.local.staged, changed.local.modified, changed.local.untracked],
    [1, 1, 1],
  );
  await assert.rejects(
    inspect(device, "demo", scene, { action, analysis }, 2),
    /Source changed/,
  );
  offline = true;
  const cached = await inspect(
    device,
    "demo",
    scene,
    { action, refresh: true },
    2,
  );
  assert.equal(cached?.pull?.number, 2);
  assert.ok(cached?.error);
  await inspect(device, "demo", scene, { action, unlink: true }, 2);
  offline = false;
  assert.equal(
    (await inspect(device, "demo", scene, { action, refresh: true }, 2))?.pull,
    undefined,
  );
});
