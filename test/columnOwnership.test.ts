import assert from "node:assert/strict";
import test from "node:test";
import { changedLines, classify, type Impact } from "../src/cloud/impact.ts";

const change = { path: "migrations/bookings.ts", kind: "modified" };

function migration(...rows: string[]) {
  const diff = ["+++ b/" + change.path, "@@ -1 +1 @@", ...rows].join("\n");
  const facts = changedLines(diff).get(change.path);
  return (
    line: number,
    field: string,
    table = "bookings",
    ref: { impact?: Impact; original?: boolean } = { impact: "direct" },
    support = false,
  ) => classify(facts, { table, field }, change, { line, ...ref }, support);
}

test("Knex binds the helper's column argument to the callback table at its declaration", () => {
  const check = migration(
    "+const TABLE = 'bookings';",
    "+const OWNER = { column: 'tenant_id', parent: 'tenants' };",
    "+const OTHER = { column: 'tenant_id', parent: 'tenants' };",
    "+await ensureTable(knex, TABLE, COLUMNS, (table) => {",
    "+  bigIntForeignKey(table, OWNER.column, 'id', OWNER.parent);",
    "+  table.integer('category').nullable();",
    "+});",
  );
  assert.deepEqual(check(2, "tenant_id"), { impact: "direct", line: 2 });
  assert.deepEqual(check(6, "category"), { impact: "direct", line: 6 });
  assert.equal(check(2, "tenant_id", "tenants").impact, "related");
  assert.equal(check(2, "tenants").impact, "related");
  assert.equal(check(3, "tenant_id").impact, "related");
  assert.equal(check(5, "id").impact, "related");
  for (const ref of [{}, { impact: "related" as const }])
    assert.equal(check(2, "tenant_id", "bookings", ref).impact, "related");
  const original = { original: true };
  assert.equal(check(2, "tenant_id", "bookings", original).impact, "direct");
  assert.equal(
    check(2, "tenant_id", "bookings", original, true).impact,
    "related",
  );
});

test("Knex keeps array entries on their own lines in a destructuring loop", () => {
  const check = migration(
    "+const SOURCES = [",
    "+  { column: 'tenant_id', parent: 'tenants' },",
    "+  { column: 'user_id', parent: 'users' },",
    "+];",
    "+await knex.schema.alterTable('bookings', (t) => {",
    "+  for (const { column, parent } of SOURCES) {",
    "+    t",
    "+      .bigInteger(column)",
    "+      .references('id').inTable(parent);",
    "+  }",
    "+});",
  );
  assert.deepEqual(check(2, "tenant_id"), { impact: "direct", line: 2 });
  assert.deepEqual(check(3, "user_id"), { impact: "direct", line: 3 });
  assert.equal(check(2, "user_id").impact, "related");
  assert.equal(check(2, "tenant_id", "tenants").impact, "related");
  assert.equal(check(9, "id").impact, "related");
});

test("resolve only visible constants and plain object properties", () => {
  const check = migration(
    "+const OWNER = { column: 'tenant_id', parent: 'tenants' };",
    "+const DYNAMIC = { column: 'owner_id', ...overrides };",
    "+const DUPLICATE = { column: 'original', column: 'replacement' };",
    "+async function up(knex) {",
    "+  const TABLE = 'bookings';",
    "+  await ensureTable(knex, TABLE, COLUMNS, (t) => {",
    "+    t.bigInteger(OWNER.column);",
    "+    t.bigInteger(DYNAMIC.column);",
    "+    t.bigInteger(DUPLICATE.column);",
    "+  });",
    "+}",
    "+await ensureTable(knex, TABLE, COLUMNS, (t) => {",
    "+  t.integer('orphan');",
    "+});",
  );
  assert.equal(check(1, "tenant_id").impact, "direct");
  assert.equal(check(2, "owner_id").impact, "related");
  assert.equal(check(3, "original").impact, "related");
  assert.equal(check(3, "replacement").impact, "related");
  assert.equal(check(13, "orphan").impact, "related");
});

test("ignore comments, unrelated receivers, shadowing and uses outside the callback", () => {
  const check = migration(
    "+const OWNER = { column: 'tenant_id' };",
    "+await knex.schema.createTable('bookings', (t) => {",
    "+  /*",
    "+  t.string('comment');",
    "+  */",
    "+  unrelated.integer('unrelated');",
    "+  t.foreign('external_id').references('tenants.id');",
    "+  use((t) => { t.integer('shadow'); });",
    "+  const OWNER = lookup();",
    "+  bigIntForeignKey(t, OWNER.column, 'id', 'tenants');",
    "+});",
    "+t.string('outside');",
    "+await knex.schema.createTable('users', (t) => {",
    "+  t.string('name');",
    "+});",
  );
  for (const [line, field] of [
    [1, "tenant_id"],
    [4, "comment"],
    [6, "unrelated"],
    [7, "external_id"],
    [8, "shadow"],
    [12, "outside"],
    [14, "name"],
  ] as const)
    assert.equal(check(line, field).impact, "related", field);
  assert.equal(check(14, "name", "users").impact, "direct");
});

test("only changed and verifiable lines in the same hunk qualify", () => {
  const check = migration(
    " await knex.schema.alterTable('bookings', (t) => {",
    "   t.integer('unchanged');",
    "+  t.integer('changed');",
    "@@ -30 +31 @@",
    "+  t.integer('unknown');",
    " });",
  );
  assert.equal(check(2, "unchanged").impact, "related");
  assert.equal(check(3, "changed").impact, "direct");
  assert.equal(check(31, "unknown").impact, "related");
});

test("ignore reassigned columns and builders and shadowed function parameters", () => {
  const check = migration(
    "+const OWNER = { column: 'tenant_id', parent: 'tenants' };",
    "+async function other(knex, OWNER) {",
    "+  await knex.schema.createTable('bookings', (t) => {",
    "+    t.integer(OWNER.column);",
    "+  });",
    "+}",
    "+OWNER.column = 'account_id';",
    "+await knex.schema.createTable('bookings', (t) => {",
    "+  t.integer(OWNER.column);",
    "+  t = unrelated;",
    "+  t.integer('unrelated');",
    "+});",
  );
  assert.equal(check(1, "tenant_id").impact, "related");
  assert.equal(check(11, "unrelated").impact, "related");
});

test("a direct ensureTable list citation opens its own callback's added column definition", () => {
  const check = migration(
    "+const TABLE = 'bookings';",
    "+const COLUMNS = [",
    "+  'user_id',",
    "+  'unused',",
    "+  // 'user_id',",
    "+];",
    "+const SOURCES = [",
    "+  { column: 'user_id', parent: 'users' },",
    "+];",
    "+await ensureTable(knex, TABLE, COLUMNS, (t) => {",
    "+  for (const { column, parent } of SOURCES) {",
    "+    t.bigInteger(column).references('id').inTable(parent);",
    "+  }",
    "+});",
    "+await ensureTable(knex, TABLE, OTHER, (t) => {",
    "+  t.string('unused');",
    "+});",
    "+await knex.schema.createTable('users', (t) => {",
    "+  t.integer('user_id');",
    "+});",
  );
  assert.deepEqual(check(3, "user_id"), { impact: "direct", line: 8 });
  assert.equal(check(3, "user_id", "users").impact, "related");
  assert.equal(check(3, "unused").impact, "related");
  assert.equal(check(4, "unused").impact, "related");
  assert.equal(check(5, "user_id").impact, "related");
  for (const ref of [{}, { original: true }, { impact: "related" as const }])
    assert.deepEqual(check(3, "user_id", "bookings", ref), {
      impact: "related",
      line: 3,
    });
});

test("a column list cannot redirect through uncertain bindings or unchanged evidence", () => {
  for (const [declaration, update, entry, definition] of [
    ["let", "", "+", "+"],
    ["const", "COLUMNS.pop();", "+", "+"],
    ["const", "const COLUMNS = getColumns();", "+", "+"],
    ["const", "", " ", "+"],
    ["const", "", "+", " "],
  ] as const) {
    const check = migration(
      "+" + declaration + " COLUMNS = [",
      entry + "  'user_id',",
      "+];",
      "+async function up(knex) {",
      "+" + update,
      "+  await ensureTable(knex, 'bookings', COLUMNS, (t) => {",
      definition + "    t.integer('user_id');",
      "+  });",
      "+}",
    );
    assert.equal(check(2, "user_id").impact, "related");
  }
});

test("a reused list entry cannot select between competing definitions", () => {
  const check = migration(
    "+const COLUMNS = [",
    "+  'user_id',",
    "+];",
    "+await ensureTable(knex, 'bookings', COLUMNS, (t) => {",
    "+  t.integer('user_id');",
    "+});",
    "+await ensureTable(knex, 'bookings', COLUMNS, (t) => {",
    "+  t.bigInteger('user_id');",
    "+});",
  );
  assert.equal(check(2, "user_id").impact, "related");
});

test("typed and destructured locals never fall through to an outer table", () => {
  for (const inner of [
    "const TABLE: string = 'users';",
    "const { TABLE } = config;",
    "const { other: TABLE } = config;",
    "const [TABLE] = tables;",
    "const TABLE: TableName = pickTable();",
  ]) {
    const check = migration(
      "+const TABLE = 'bookings';",
      "+async function up(knex) {",
      "+" + inner,
      "+  await knex.schema.alterTable(TABLE, (t) => {",
      "+    t.integer('amount');",
      "+  });",
      "+}",
      "+await knex.schema.alterTable(TABLE, (t) => {",
      "+  t.integer('amount');",
      "+});",
    );
    assert.equal(check(5, "amount").impact, "related", inner);
    if (inner.includes(": string"))
      assert.equal(check(5, "amount", "users").impact, "direct");
    assert.equal(check(9, "amount").impact, "direct");
  }
});

test("nested patterns and object literals preserve the scope of table bindings", () => {
  for (const inner of [
    ["const { schema = 'public', TABLE } = config;"],
    ["const {", "  TABLE,", "} = config;"],
    ["const TABLE = 'users';", "let options = {", " nullable: true,", "};"],
    ["const options = {}, TABLE = 'users';"],
  ]) {
    const check = migration(
      "+const TABLE = 'bookings';",
      "+async function up(knex) {",
      ...inner.map((s) => "+" + s),
      "+  await knex.schema.alterTable(TABLE, (t) => {",
      "+    t.integer('amount');",
      "+  });",
      "+}",
    );
    const line = inner.length + 4;
    assert.equal(check(line, "amount").impact, "related");
    if (inner.join("").includes("'users'"))
      assert.equal(check(line, "amount", "users").impact, "direct");
  }
});

test("migration entry points preserve local bindings in module exports", () => {
  for (const entry of [
    "export const up = async (knex: Knex) => {",
    "exports.up = async function(knex) {",
    "module.exports.up = function(knex) {",
  ]) {
    const check = migration(
      "+const TABLE = 'users';",
      "+" + entry,
      "+  const TABLE = 'bookings';",
      "+  return knex.schema.alterTable(TABLE, function(t) {",
      "+    t.integer('amount');",
      "+  });",
      "+};",
    );
    assert.equal(check(5, "amount").impact, "direct", entry);
    assert.equal(check(5, "amount", "users").impact, "related", entry);
  }
});
