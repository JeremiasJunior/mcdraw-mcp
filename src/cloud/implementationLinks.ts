import { createRequire } from "node:module";
import { posix } from "node:path";
import type ts from "typescript";
import { filePurpose } from "./filePurpose.ts";

const load = createRequire(import.meta.url);
type Location = { path: string; line: number };
type Names = Map<string, number>;
type Operation = { path: string; tables: Names; fields: Names };

// Only whole, regular files in the local PR diff. Never resolve modules or
// execute a migration. The caller also checks the range's Git inventory.
export function implementationLinks(
  diff: string,
  prefix: string,
  files: { path: string; kind: string }[],
) {
  const operations: Operation[] = [];
  const deleted = new Map<string, string>();
  const targets = new Map<string, Location | null>();
  const sources = new Map(
    files
      .filter(
        (f) =>
          f.path.startsWith(prefix) &&
          /\.[cm]?[jt]s$/.test(f.path) &&
          !/\.d\.[cm]?ts$/.test(f.path) &&
          filePurpose(f.path) === "source",
      )
      .map((f) => [f.path, f.kind]),
  );
  const folders = new Set(
    [...sources]
      .filter(([, kind]) => kind === "deleted")
      .map(([path]) => posix.dirname(path)),
  );
  for (const section of diff.split(/^diff --git /m)) {
    const header = section.match(
      /^.*\n(new|deleted) file mode 100(?:644|755)\nindex [a-f0-9]+\.\.[a-f0-9]+\n--- (.+)\n\+\+\+ (.+)\n@@ [^\n]+@@[^\n]*\n/,
    );
    if (!header || section.length > 1024 * 1024) continue;
    const added = header[1] === "new";
    const path = header[added ? 3 : 2]!.slice(2).replace(/\t$/, "");
    const folder = posix.dirname(path);
    const migration = added && /(?:^|\/)migrations?\//i.test(path);
    if (
      (!migration && !folders.has(folder)) ||
      sources.get(path) !== (added ? "added" : "deleted")
    )
      continue;
    const rows = section.slice(header[0].length).trimEnd().split("\n");
    if (rows.at(-1)?.startsWith("\\ ")) rows.pop();
    if (!rows.every((row) => row.startsWith(added ? "+" : "-"))) continue;
    const text = rows.map((row) => row.slice(1)).join("\n");
    const ts: typeof import("typescript") = load("typescript");
    let file: ts.SourceFile;
    try {
      file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
    } catch {
      // A pathological file must not suppress the remaining Git edits.
      continue;
    }
    const line = (node: ts.Node) =>
      file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    const declarations = namedImplementations(ts, file);
    const up = declarations.get("up")?.body;
    if (migration && up) migrationOperations(ts, up, line, path, operations);
    // A single named implementation in the deleted module must reappear
    // as a unique declaration in the same directory. Imports don't count.
    if (!added) {
      const [name] = declarations.keys();
      if (declarations.size === 1 && name)
        deleted.set(path, posix.join(folder, name));
    } else {
      for (const [name, { node }] of declarations) {
        const key = posix.join(folder, name);
        targets.set(key, targets.has(key) ? null : { path, line: line(node) });
      }
    }
  }
  return {
    replacement(path: string) {
      const key = deleted.get(path);
      return key ? targets.get(key) : undefined;
    },
    columns(table: string, field: string) {
      const links: Location[] = [];
      for (const op of operations) {
        const line = op.fields.get(field);
        if (line && op.tables.has(table)) links.push({ path: op.path, line });
      }
      return links;
    },
  };
}

// Resolve only definitions in this file. Imports, type exports and
// re-exports from another module are not implementations.
function namedImplementations(
  ts: typeof import("typescript"),
  file: ts.SourceFile,
) {
  type Definition = { node: ts.Node; body?: ts.Block };
  const locals = new Map<string, Definition>();
  const names = new Map<string, string>();
  const result = new Map<string, Definition>();
  function definition(
    node: ts.Node,
    init: ts.Expression,
  ): Definition | undefined {
    if (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
      return { node, body: ts.isBlock(init.body) ? init.body : undefined };
    if (ts.isCallExpression(init)) return { node };
  }
  function assign(name: string, node: ts.Node, value: ts.Expression) {
    names.delete(name);
    result.delete(name);
    const def = definition(node, value);
    if (def) result.set(name, def);
    else if (ts.isIdentifier(value)) names.set(name, value.text);
  }
  for (const stmt of file.statements) {
    const modifiers = ts.canHaveModifiers(stmt)
      ? ts.getModifiers(stmt)
      : undefined;
    const exported =
      modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
      !modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      locals.set(stmt.name.text, { node: stmt.name, body: stmt.body });
      if (exported) names.set(stmt.name.text, stmt.name.text);
    } else if (
      ts.isVariableStatement(stmt) &&
      stmt.declarationList.flags & ts.NodeFlags.Const
    ) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const def = definition(decl.name, decl.initializer);
        if (def) locals.set(decl.name.text, def);
        if (exported) names.set(decl.name.text, decl.name.text);
      }
    } else if (
      ts.isExportDeclaration(stmt) &&
      !stmt.moduleSpecifier &&
      !stmt.isTypeOnly &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const el of stmt.exportClause.elements)
        if (!el.isTypeOnly && el.name.text !== "default")
          names.set(el.name.text, (el.propertyName ?? el.name).text);
    } else if (
      ts.isExpressionStatement(stmt) &&
      ts.isBinaryExpression(stmt.expression) &&
      stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const { left, right } = stmt.expression;
      if (left.getText(file) === "module.exports") {
        result.clear();
        names.clear();
        if (!ts.isObjectLiteralExpression(right)) continue;
        for (const prop of right.properties) {
          if (
            !prop.name ||
            !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
          ) {
            // A spread or computed property may replace earlier names.
            result.clear();
            names.clear();
            continue;
          }
          const name = prop.name.text;
          if (ts.isShorthandPropertyAssignment(prop))
            assign(name, prop, prop.name);
          else if (ts.isPropertyAssignment(prop))
            assign(name, prop.name, prop.initializer);
          else if (ts.isMethodDeclaration(prop) && prop.body) {
            names.delete(name);
            result.set(name, { node: prop.name, body: prop.body });
          }
        }
      } else if (
        ts.isPropertyAccessExpression(left) &&
        /^(?:module\.)?exports$/.test(left.expression.getText(file))
      )
        assign(left.name.text, left, right);
    }
  }
  for (const [name, local] of names) {
    const def = locals.get(local);
    if (def) result.set(name, def);
  }
  return result;
}

// Keep the two sets separate. Several fields may share a source line,
// and two nested loops need no expansion into a Cartesian product.
function migrationOperations(
  ts: typeof import("typescript"),
  body: ts.Block,
  line: (node: ts.Node) => number,
  path: string,
  operations: Operation[],
) {
  function literals(nodes: readonly ts.Expression[]) {
    const values: Names = new Map();
    for (const node of nodes) {
      if (!ts.isStringLiteralLike(node) || !/^\w+$/.test(node.text)) return;
      values.set(node.text, line(node));
    }
    return values;
  }
  function walk(block: ts.Block, scope: Map<string, Names>) {
    function names(arg: ts.Expression) {
      return ts.isIdentifier(arg) ? scope.get(arg.text) : literals([arg]);
    }
    for (const stmt of block.statements) {
      if (
        ts.isForOfStatement(stmt) &&
        ts.isBlock(stmt.statement) &&
        ts.isVariableDeclarationList(stmt.initializer) &&
        stmt.initializer.flags & ts.NodeFlags.Const &&
        ts.isArrayLiteralExpression(stmt.expression)
      ) {
        const id = stmt.initializer.declarations[0]?.name;
        const values = literals(stmt.expression.elements);
        if (
          id &&
          ts.isIdentifier(id) &&
          values?.size &&
          !scope.has(id.text) &&
          scope.size < 2
        )
          walk(stmt.statement, new Map(scope).set(id.text, values));
        continue;
      }
      if (ts.isVariableStatement(stmt)) {
        // Setup is common before the loop. Do not follow shadowed bindings.
        if (
          stmt.declarationList.declarations.some(
            ({ name }) =>
              !ts.isIdentifier(name) ||
              scope.has(name.text) ||
              ["ensureColumn", "addColumn", "knex"].includes(name.text),
          )
        )
          return;
        continue;
      }
      if (!ts.isExpressionStatement(stmt)) return;
      const call = ts.isAwaitExpression(stmt.expression)
        ? stmt.expression.expression
        : stmt.expression;
      if (
        !ts.isCallExpression(call) ||
        !ts.isIdentifier(call.expression) ||
        !["ensureColumn", "addColumn"].includes(call.expression.text)
      )
        continue;
      const [first, second, third] = call.arguments;
      if (!first || !second) continue;
      const knex =
        ts.isIdentifier(first) &&
        first.text === "knex" &&
        !scope.has(first.text);
      const table = knex ? second : first;
      const field = knex ? third : second;
      if (
        !field ||
        (ts.isIdentifier(table) &&
          ts.isIdentifier(field) &&
          table.text === field.text)
      )
        continue;
      const tables = names(table),
        fields = names(field);
      if (tables && fields) operations.push({ path, tables, fields });
    }
  }
  walk(body, new Map());
}
