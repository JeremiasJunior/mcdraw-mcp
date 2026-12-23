import { test } from "node:test";
import assert from "node:assert/strict";
import {
  advance,
  defaults,
  preferences,
  updateJob,
  type Automation,
  type Job,
  type Preferences,
} from "../src/cloud/automation.ts";
import { decodeAgent, cliArgs, type Agent } from "../src/cloud/agents.ts";
import { review, patches, revisionFile } from "../src/cloud/review.ts";
import { parsePlan } from "../src/plan/schema.ts";
import { listItems } from "../src/plan/relevance.ts";
import { storagePlan } from "./planFixture.ts";

const linked = {
  now: 1000,
  version: 1,
  reason: "linked" as const,
  notification: "first",
  fingerprint: "a".repeat(64),
  complete: false,
  offline: false,
};
const auto: Preferences = { ...defaults, mode: "automatic", agent: "codex" };
test("asks once, dismisses just that PR revision and never starts in manual mode", () => {
  const state: Automation = {};
  advance(state, defaults, linked);
  assert.equal(state.notice?.key, "first");
  assert.equal(state.job, undefined);
  advance(state, defaults, {
    ...linked,
    reason: undefined,
    control: { kind: "dismiss", key: "first" },
  });
  advance(state, defaults, { ...linked, reason: undefined });
  assert.equal(state.notice, undefined);
  advance(
    state,
    { ...defaults, mode: "manual" },
    { ...linked, reason: "push" },
  );
  assert.deepEqual(state, {});
  assert.throws(() =>
    advance(state, defaults, {
      ...linked,
      offline: true,
      control: { kind: "start" },
    }),
  );
  assert.throws(() => preferences.parse({ ...auto, events: [] }));
});
test("coalesces pushes and rejects superseded, cancelled or duplicate completions", () => {
  const state: Automation = {};
  advance(state, auto, linked);
  const first = state.job!;
  assert.equal(first.due, 1000);
  const push = {
    ...linked,
    reason: "push" as const,
    now: 5000,
    fingerprint: "b".repeat(64),
  };
  advance(state, auto, push);
  assert.equal(first.status, "cancelled");
  assert.equal(state.job!.due, 125000);
  const id = state.job!.id;
  advance(state, auto, { ...push, now: 8000 });
  assert.equal(state.job!.id, id);
  assert.equal(state.job!.due, 125000);
  const next = { ...push, now: 9500, fingerprint: "c".repeat(64) };
  advance(state, auto, next);
  assert.equal(state.job!.due, 129500);
  const update = { progress: 3, total: 3, status: "complete" as const, id };
  assert.throws(() => updateJob(state, update, 130000));
  advance(state, auto, {
    ...next,
    reason: undefined,
    control: { kind: "cancel" },
  });
  assert.throws(() =>
    updateJob(state, { ...update, id: state.job!.id }, 130000),
  );
  advance(state, auto, { ...next, complete: true });
  assert.equal(state.job!.status, "cancelled");
  advance(state, auto, {
    ...next,
    reason: undefined,
    complete: true,
    control: { kind: "start", force: true },
  });
  updateJob(state, { ...update, id: state.job!.id }, 131000);
  assert.throws(() =>
    updateJob(state, { ...update, id: state.job!.id }, 132000),
  );
});
test("disabling an automatic trigger prevents a queued provider call", () => {
  const state: Automation = {};
  advance(state, auto, { ...linked, reason: "merged" });
  assert.ok(!state.job);
  advance(state, auto, linked);
  advance(state, defaults, { ...linked, reason: undefined });
  assert.equal((state as Automation).job?.status, "cancelled");
});

test("parses structured provider outputs and usage without tools", () => {
  const result = { findings: [] };
  const usage = { input_tokens: 11, output_tokens: 2 };
  assert.equal(
    decodeAgent(
      "claude",
      JSON.stringify({
        structured_output: result,
        usage: { ...usage, cache_read_input_tokens: 4 },
      }),
    ).tokens,
    17,
  );
  assert.equal(
    decodeAgent(
      "codex",
      JSON.stringify({ type: "turn.completed", usage }),
      JSON.stringify(result),
    ).tokens,
    13,
  );
  assert.throws(() =>
    decodeAgent("codex", "", JSON.stringify({ findings: [{}] })),
  );
  assert.throws(() => decodeAgent("claude", '{"is_error":true}'));
  assert.ok(cliArgs("codex", "", "").includes("--ignore-user-config"));
  assert.ok(cliArgs("claude", "", "").includes("--strict-mcp-config"));
});
const diff = [
  "diff --git a/.env b/.env",
  "+++ b/.env",
  "@@ -0,0 +1 @@",
  "+omit_me",
  "diff --git a/file.ts b/file.ts",
  "--- a/file.ts",
  "+++ b/file.ts",
  "@@ -1,2 +1,3 @@",
  " one",
  "-old",
  "+api_key = omit_me",
  "+three",
].join("\n");
const plan = parsePlan(storagePlan);
const job: Job = {
  id: "a",
  version: 1,
  fingerprint: linked.fingerprint,
  agent: "codex",
  reason: "manual",
  status: "running",
  progress: 0,
  total: 1,
  due: 1,
};
test("checks every view with only valid citations and reuses identical batches", async () => {
  assert.deepEqual(patches(diff), [
    { path: "file.ts", lines: [" 1 one", "- old", "+3 three"] },
  ]);
  let calls = 0;
  const agent: Agent = async (_, prompt) => {
    assert.ok(!prompt.includes("omit_me"));
    const { items } = JSON.parse(prompt.split("\n").at(-1)!);
    calls++;
    return {
      tokens: 12,
      findings: items.map(({ id }: { id: string }, i: number) => ({
        item: id,
        status: "changed",
        observed: "test",
        observedTarget: null,
        evidence: [i ? "file.ts:3" : "file.ts:2"],
      })),
    };
  };
  const signal = new AbortController().signal;
  const progress = async () => {};
  const { report, tokens } = await review(
    plan,
    diff,
    job,
    undefined,
    agent,
    signal,
    progress,
  );
  assert.equal(report.findings.length, listItems(plan).length);
  assert.equal(report.findings[0]?.status, "unverified");
  assert.ok(report.findings.some((f) => f.status === "changed"));
  assert.equal(tokens, calls * 12);
  const before = calls;
  await review(plan, diff, job, report, agent, signal, progress);
  assert.equal(calls, before);
  await review(plan, diff + " changed", job, report, agent, signal, progress);
  assert.ok(calls > before);
  await assert.rejects(
    review(
      plan,
      diff,
      job,
      undefined,
      async () => ({ findings: [] }),
      signal,
      progress,
    ),
    /skipped/,
  );
  await assert.rejects(
    review(plan, diff, job, undefined, agent, AbortSignal.abort(), progress),
  );
});
test("reads evidence from the recorded commit and rejects paths outside it", async () => {
  const sha = "a".repeat(40);
  const file = await revisionFile(
    ".",
    "org/repo",
    sha,
    "src/example:2",
    async (_cwd, bin, args) => {
      assert.equal(bin, "git");
      assert.deepEqual(args, ["cat-file", "blob", sha + ":src/example"]);
      return "old\nrevision";
    },
  );
  assert.equal(file.line, 2);
  for (const path of ["../outside:1", "/outside:1", ".env:1", "src/test:0"])
    await assert.rejects(
      revisionFile(".", "org/repo", sha, path, async () => assert.fail()),
    );
});
