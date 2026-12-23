import { filePurpose } from "../src/cloud/filePurpose.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePlan } from "../src/plan/schema.ts";
import { referencePlan, storagePlan } from "./planFixture.ts";
import {
  executeMapping,
  prepareMapping,
  quoteMapping,
  type Mapper,
} from "../src/cloud/mapping.ts";
import { mappingRequest } from "../src/cloud/mappingSchema.ts";

const plan = parsePlan(storagePlan);
const changes = [
  "session.ts",
  "session.py",
  "session.go",
  "session.rb",
  "session.sql",
  "予約.rs",
]
  .map((file, i) =>
    [
      "diff --git a/" + file + " b/" + file,
      "--- a/" + file,
      "+++ b/" + file,
      "@@ -1 +1,3 @@",
      " old",
      "+" +
        [
          "function Session() {}",
          "def session():",
          "func Session() {}",
          "class Session",
          "create table sessions",
          "struct Session;",
        ][i],
      "+API_KEY = 'do not share'",
    ].join("\n"),
  )
  .join("\n");
const noop = async () => {};
test("mapping uses visible additions only across languages, separates uncertainty and reuses identical batches", async () => {
  const input = prepareMapping(
    plan,
    changes + "\ndiff --git a/.env b/.env\n+++ b/.env\n@@ -0,0 +1 @@\n+private",
    "balanced",
  );
  assert.equal(input.coverage.included, 6);
  let calls = 0;
  const mapper: Mapper = async (_, prompt) => {
    calls++;
    assert.doesNotMatch(prompt, /do not share|private|\.env/);
    const link = {
      item: 0,
      file: 0,
      line: 2,
      impact: "direct" as const,
      purpose: "source" as const,
      uncertain: false,
    };
    return {
      tokens: 50,
      links: [
        ...Array.from({ length: 6 }, (_, file) => ({
          ...link,
          file,
          purpose:
            file === 1
              ? ("test" as const)
              : file === 2
                ? ("documentation" as const)
                : link.purpose,
          uncertain: file === 5,
        })),
        link,
        { ...link, item: -1 },
        { ...link, item: 1, line: 1 },
        { ...link, item: 1, line: 3 },
        { ...link, file: 10 },
      ],
    };
  };
  const run = (
    agent: "codex" | "claude",
    previous?: Awaited<ReturnType<typeof executeMapping>>,
  ) =>
    executeMapping(
      input,
      agent,
      "balanced",
      "head",
      new AbortController().signal,
      noop,
      mapper,
      previous,
    );
  const first = await run("codex");
  assert.equal(first.links.length, 6);
  assert.equal(first.links.filter((l) => l.uncertain).length, 1);
  assert.deepEqual(
    first.links.filter((l) => l.impact === "related").map((l) => l.purpose),
    ["test", "documentation"],
  );
  assert.equal(first.tokens, 50);
  assert.equal((await run("codex", first)).tokens, 0);
  assert.equal(calls, 1);
  await run("claude", first);
  assert.equal(calls, 2);
});
test("context grows with strategy, samples each file and cancellation stops before sending", async () => {
  const diff = changes.replaceAll(
    " old",
    Array.from(
      { length: 300 },
      (_, i) => "+export function getSession" + i + "() {}",
    ).join("\n"),
  );
  const [small, mid, full] = (["economy", "balanced", "deep"] as const).map(
    (mode) => prepareMapping(plan, diff, mode),
  );
  assert.equal(small!.coverage.included, 6);
  assert.ok(
    small!.coverage.sent < mid!.coverage.sent &&
      mid!.coverage.sent < full!.coverage.sent,
  );
  const signal = new AbortController();
  let calls = 0;
  await assert.rejects(
    executeMapping(
      mid!,
      "codex",
      "balanced",
      "x",
      signal.signal,
      async () => signal.abort(),
      async () => {
        calls++;
        return { links: [] };
      },
    ),
    { name: "AbortError" },
  );
  assert.equal(calls, 0);
  assert.throws(() => prepareMapping(plan, "", "deep"), /No eligible/);
  assert.equal(
    mappingRequest.safeParse({
      kind: "start",
      provider: "codex",
      strategy: "balanced",
      quote: "a".repeat(64),
      args: ["unsafe"],
    }).success,
    false,
  );
});
test("a quote binds the provider, version, selection and project scope", async () => {
  const quote = async (fingerprint: string, provider: "claude" | "codex") =>
    quoteMapping(
      ".",
      "org/project",
      {
        number: 1,
        headRefOid: "a".repeat(40),
        baseRefOid: "b".repeat(40),
        headRefName: "main",
        state: "OPEN",
        title: "Test",
        isCrossRepository: false,
      },
      plan,
      "balanced",
      provider,
      fingerprint,
      async (_, __, args) =>
        args.includes("--show-prefix")
          ? "src/"
          : changes + "\n" + changes.replaceAll("b/session.", "b/src/session."),
    );
  const first = await quote("a", "claude");
  assert.equal(first.input.coverage.included, 5);
  assert.ok(
    first.input.batches.every((b) =>
      b.chunks.every((c) => c.path.startsWith("src/")),
    ),
  );
  assert.notEqual(
    first.estimate.quote,
    (await quote("a", "codex")).estimate.quote,
  );
  assert.notEqual(
    first.estimate.quote,
    (await quote("b", "claude")).estimate.quote,
  );
});

test("credential assignments stay out of both unchanged context and additions", async () => {
  const diff = [
    "diff --git a/config.py b/config.py",
    "+++ b/config.py",
    "@@ -1,3 +1,5 @@",
    " AWS_ACCESS_KEY_ID = 'fake-id'",
    " AWS_SECRET_ACCESS_KEY = 'fake-secret'",
    "-timeout = 1",
    "+timeout = 2",
    "+serviceToken: 'fake-token'",
    "+DB_PASSWORD = 'fake-password'",
  ].join("\n");
  for (const mode of ["economy", "balanced", "deep"] as const) {
    const prepared = prepareMapping(plan, diff, mode);
    assert.equal(prepared.coverage.sent, 1);
    assert.doesNotMatch(
      prepared.batches[0]!.prompt,
      /fake-|AWS_|serviceToken|DB_PASSWORD/,
    );
    assert.match(prepared.batches[0]!.prompt, /timeout = 2/);
  }
});

test("reversing a message reassesses its links even with the same labels and code", async () => {
  const drawing = parsePlan(referencePlan);
  const view = drawing.views.find((v) => v.form === "sequence")!;
  const book = view.messages.find((m) => m.id === "book")!;
  const calls: string[][] = [];
  const mapper: Mapper = async (_, prompt) => {
    const items = JSON.parse(prompt.split("\n").at(-1)!).items;
    const row = items.find((item: unknown[]) => item[2] === book.label);
    const { from, to } = row[4];
    calls.push([items[from][2], items[to][2]]);
    return {
      links:
        calls.length === 1
          ? [
              {
                item: row[0],
                file: 0,
                line: 2,
                impact: "direct" as const,
                purpose: "source" as const,
                uncertain: false,
              },
            ]
          : [],
    };
  };
  const run = (
    fp: string,
    previous?: Awaited<ReturnType<typeof executeMapping>>,
  ) =>
    executeMapping(
      prepareMapping(drawing, changes, "balanced"),
      "codex",
      "balanced",
      fp,
      new AbortController().signal,
      noop,
      mapper,
      previous,
    );
  const first = await run("one");
  [book.from, book.to] = [book.to, book.from];
  const second = await run("two", first);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], [...calls[1]!].reverse());
  assert.equal(first.links.length, 1);
  assert.equal(second.links.length, 0);
  const data = prepareMapping(plan, changes, "balanced");
  const items = JSON.parse(data.batches[0]!.prompt.split("\n").at(-1)!).items;
  assert.equal(
    items[data.ids.indexOf("users-id")][4].parent,
    data.ids.indexOf("users-table"),
  );
});

test("support classification crosses languages and preserves ordinary source names", () => {
  for (const name of [
    "tests/予約.rs",
    "spec/lib.rb",
    "test_book.py",
    "book_test.go",
    "BookingTest.java",
    "TestBooking.kt",
    "booking.spec.ts",
    "e2e/x",
    "__tests__/一覧",
    "book.cy.js",
    "reserve_spec.rb",
  ])
    assert.equal(filePurpose(name, "source"), "test", name);
  for (const name of [
    "test/README",
    "AUTHORS",
    "LICENSE.txt",
    "guide.mdx",
    "docs/intro",
    "changelog.rst",
  ])
    assert.equal(filePurpose(name), "documentation", name);
  for (const name of [
    "contest/Book.ts",
    "testimony.py",
    "api/src/authors.ts",
    "license.go",
    "changelog.rb",
    "latest.go",
    "inspection.rb",
    "book.sql",
  ])
    assert.equal(filePurpose(name), "source", name);
  assert.equal(filePurpose("custom.checks", "test"), "test");
  assert.equal(filePurpose("custom.page", "documentation"), "documentation");
  assert.equal(filePurpose(".github/workflows/y.yml"), "support");
});
