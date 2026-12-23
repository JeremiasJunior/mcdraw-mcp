import { patches } from "./review.ts";
import { knexColumns } from "./knexColumns.ts";
import type { Plan } from "../plan/schema.ts";

export type Impact = "direct" | "related";
type Facts = {
  replacements: Map<number, number>;
  added: Set<number>;
  definitions: Map<string, number>;
  columns: Map<number, { tables: string[]; name: string; definition?: number }>;
};
type Owner = { table: string; field?: string };
export type Changes = Map<string, Facts>;

// Read the changed lines once per range. A reference to a table in
// a foreign key or a query must never count as creating that table.
export function changedLines(diff: string): Changes {
  const changes: Changes = new Map();
  const offsets = new Map<string, Map<number, number>>();
  const files = patches(diff, (path, base, head) => {
    if (!offsets.has(path)) offsets.set(path, new Map());
    offsets.get(path)!.set(base, head);
  });
  for (const file of files) {
    const additions = new Set<number>(),
      definitions: Facts["definitions"] = new Map();
    const migration =
      /(?:^|\/)(?:migrations?|schema)(?:\/|\.)/i.test(file.path) ||
      /\.sql$/i.test(file.path);
    const columns: Facts["columns"] = new Map();
    let currentTable: string | undefined;
    let previousLine = 0;
    const knex = migration && /\.[cm]?[jt]s$/i.test(file.path);
    const rows: string[] = [];
    function flushKnex() {
      if (!rows.length) return;
      knexColumns(
        rows,
        previousLine - rows.length + 1,
        (table, { name, line }, citation) => {
          if (!additions.has(line)) return;
          const existing = columns.get(line);
          if (!existing) columns.set(line, { tables: [table], name });
          else if (existing.name === name) existing.tables.push(table);
          // An ensureTable list only corroborates its own callback. Reject
          // a reused entry when it points to more than one definition.
          if (!citation || !additions.has(citation)) return;
          const prior = columns.get(citation);
          if (!prior)
            columns.set(citation, { tables: [table], name, definition: line });
          else if (prior.definition !== line) prior.tables = [];
          else if (prior.tables.length) prior.tables.push(table);
        },
      );
      rows.length = 0;
    }
    const lists = new Map<string, string[]>();
    const loops = new Map<string, string[]>();
    let columnCall = "";
    const names = new Map<string, { name: string; line: number }>();
    for (const row of file.lines) {
      if (row[0] === "-") continue;
      const line = Number(row.slice(1, row.indexOf(" ", 1)));
      if (line !== previousLine + 1) {
        currentTable = undefined;
        flushKnex();
      }
      previousLine = line;
      const added = row[0] === "+";
      if (added) additions.add(line);
      if (!migration) continue;
      const code = row.slice(row.indexOf(" ", 1) + 1).trim();
      if (knex) rows.push(code);
      const decl = code.match(
        /^(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*["'`](\w+)["'`]\s*;?$/,
      );
      if (decl) names.set(decl[1]!, { name: decl[2]!, line });
      const sql = code.match(
        /^(?:create|alter|drop)\s+table\s+(?:if\s+(?:not\s+)?exists\s+)?(?:["`]?\w+["`]?\.)?["`]?([\w]+)["`]?(?=\s|\(|;|$)/i,
      );
      if (sql) {
        currentTable = sql[1]!;
        if (added && !definitions.has(currentTable))
          definitions.set(currentTable, line);
      }
      if (currentTable) {
        const column = code.match(
          /^(?:(?:add|modify|drop|alter)\s+(?:column\s+)?)?["`]?([\w]+)["`]?\s+\w+/i,
        );
        if (added && column && !sql) {
          columns.set(line, { tables: [currentTable], name: column[1]! });
          if (!definitions.has(currentTable))
            definitions.set(currentTable, line);
        }
        if (code.includes(";")) currentTable = undefined;
      }
      // Only bind column constants used by a known schema operation with
      // a resolved owner. A column name on its own is ambiguous.
      const list = code.match(/^const\s+(\w+)\s*=\s*\[([\w\s"',]+)\]/);
      if (list)
        lists.set(
          list[1]!,
          Array.from(list[2]!.matchAll(/["'](\w+)["']/g), (m) => m[1]!),
        );
      const loop = code.match(/^for\s*\(const\s+(\w+)\s+of\s+(\w+)\)/);
      if (loop) loops.set(loop[1]!, lists.get(loop[2]!) ?? []);
      if (!added) {
        columnCall = "";
        continue;
      }
      if (
        /^(?:await\s+)?(?:\w+\.)*(?:ensureColumn|addColumn|dropColumn|alterColumn|renameColumn)\s*\(/.test(
          code,
        )
      )
        columnCall = code;
      else if (columnCall) columnCall += " " + code;
      const args = columnCall
        .replace(/\(\s*knex\s*,/, "(")
        .match(/\(\s*(?:knex,\s*)?(["']?\w+["']?)\s*,\s*(\w+)\s*[,)]/);
      if (args) {
        const target = args[1]!;
        const table =
          target.match(/^["'](\w+)["']$/)?.[1] ?? names.get(target)?.name;
        const tables = table ? [table] : loops.get(target);
        const column = names.get(args[2]!);
        if (tables?.length && column) {
          const existing = columns.get(column.line);
          if (existing) existing.tables.push(...tables);
          else
            columns.set(column.line, {
              tables: [...tables],
              name: column.name,
            });
        }
        columnCall = "";
      } else if (columnCall.length > 500 || code.includes(";")) columnCall = "";
      const fn = code.match(
        /^(?:await\s+)?(?:\w+\.)*(?:createTable(?:IfNotExists)?|ensureTable|alterTable|dropTable(?:IfExists)?)\(\s*(?:knex,\s*)?(?:["'`](\w+)["'`]|(\w+))(?=\s*[,\)])/,
      );
      if (fn?.[1]) definitions.set(fn[1], line);
      const name = fn?.[2] && names.get(fn[2]);
      if (name) definitions.set(name.name, name.line);
    }
    flushKnex();
    changes.set(file.path, {
      replacements: offsets.get(file.path) ?? new Map(),
      added: additions,
      definitions,
      columns,
    });
  }
  return changes;
}

export function schemaItems(plan: Plan) {
  return new Map<string, Owner>(
    plan.views.flatMap((view) =>
      view.form === "entities"
        ? view.tables.flatMap((t) => [
            [t.id, { table: t.label }] as const,
            ...t.fields.map(
              (f) => [f.id, { table: t.label, field: f.label }] as const,
            ),
          ])
        : [],
    ),
  );
}
export function classify(
  facts: Facts | undefined,
  owner: Owner | undefined,
  change: { path: string; kind: string },
  ref: { line?: number; impact?: Impact; original?: boolean },
  support: boolean,
): { impact: Impact; line?: number } {
  const related = { impact: "related" as const, line: ref.line };
  if (support) return related;
  // A line number can now refer to a different table after an insertion.
  // Neither an overlapping citation nor a provider role can establish DDL.
  if (owner) {
    if (!owner.field) {
      const line = facts?.definitions.get(owner.table);
      return line ? { impact: "direct", line } : related;
    }
    const target =
      ref.original && ref.line
        ? (facts?.replacements.get(ref.line) ?? ref.line)
        : ref.line;
    const column = target && facts?.columns.get(target);
    if (
      !column ||
      column.name !== owner.field ||
      !column.tables.some(
        (table) =>
          owner.table === table || owner.table.startsWith(table + " · "),
      )
    )
      return related;
    if (column.definition)
      return ref.impact === "direct" && !ref.original
        ? { impact: "direct", line: column.definition }
        : related;
    if (
      ref.impact === "direct" ||
      (ref.original && target && facts?.added.has(target))
    )
      return { impact: "direct", line: target };
    return related;
  }
  // A role is bound to the verified changed line by executeMapping. Original
  // evidence alone needs a matching edit, not just the same filename.
  if (ref.impact === "direct") return { impact: "direct", line: ref.line };
  if (!ref.original) return related;
  if (change.kind === "deleted" || change.kind === "renamed")
    return { impact: "direct", line: ref.line };
  if (ref.line !== undefined) {
    const target =
      change.kind === "added"
        ? facts?.added.has(ref.line)
          ? ref.line
          : undefined
        : facts?.replacements.get(ref.line);
    if (target !== undefined) return { impact: "direct", line: target };
  }
  return related;
}
