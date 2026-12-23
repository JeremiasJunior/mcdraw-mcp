import { createRequire } from "node:module";
import type ts from "typescript";

type Literal = { name: string; line: number };
type Binding = {
  value?: Literal;
  column?: Literal;
  entries?: Literal[];
  list?: Map<string, number>;
  loop?: Literal[];
};
type Scope = Map<string, Binding>;
type Builder = { table: string; name: string; list?: Map<string, number> };

const load = createRequire(import.meta.url);
const typed =
  /^(?:increments|bigIncrements|integer|bigInteger|smallint|tinyint|float|double|decimal|boolean|string|text|uuid|binary|date|dateTime|time|timestamp|json|jsonb|enum|enu|specificType)$/;
const callback =
  /^(?:knex\.schema\.)?(?:createTable(?:IfNotExists)?|alterTable|ensureTable)$/;

// Parse only contiguous migration patches. No filesystem resolution, type
// checking, evaluation or imports from the project under review.
export function knexColumns(
  rows: string[],
  start: number,
  record: (table: string, column: Literal, citation?: number) => void,
) {
  const text = rows.join("\n");
  if (!/(?:createTable|alterTable|ensureTable)/.test(text)) return;
  const ts: typeof import("typescript") = load("typescript");
  const file = ts.createSourceFile(
    "migration.ts",
    text,
    ts.ScriptTarget.Latest,
  );
  const line = (node: ts.Node) =>
    start + file.getLineAndCharacterOfPosition(node.getStart(file)).line;
  function literal(node?: ts.Node) {
    if (node && ts.isStringLiteralLike(node) && /^\w+$/.test(node.text))
      return { name: node.text, line: line(node) };
  }
  function objectColumn(node: ts.Node) {
    if (!ts.isObjectLiteralExpression(node)) return;
    let column: Literal | undefined;
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) return;
      if (prop.name.text !== "column") continue;
      if (column) return;
      column = literal(prop.initializer);
      if (!column) return;
    }
    return column;
  }
  function binding(node: ts.Expression): Binding {
    if (ts.isAsExpression(node)) node = node.expression;
    if (!ts.isArrayLiteralExpression(node))
      return { value: literal(node), column: objectColumn(node) };
    const list = new Map<string, number>();
    const entries: Literal[] = [];
    const seen = new Set<number>();
    for (const el of node.elements) {
      const name = literal(el);
      const entry = objectColumn(el);
      if (seen.has(line(el))) return {};
      seen.add(line(el));
      if (name && !entries.length && !list.has(name.name))
        list.set(name.name, name.line);
      else if (entry && !list.size) entries.push(entry);
      else return {};
    }
    return { list, entries };
  }
  function mask(scope: Scope, name: ts.BindingName) {
    if (ts.isIdentifier(name)) scope.set(name.text, {});
    else
      for (const el of name.elements)
        if (ts.isBindingElement(el)) mask(scope, el.name);
  }
  function resolve(scope: Scope, arg?: ts.Expression) {
    if (!arg) return;
    if (ts.isIdentifier(arg)) return scope.get(arg.text)?.value;
    if (
      ts.isPropertyAccessExpression(arg) &&
      ts.isIdentifier(arg.expression) &&
      arg.name.text === "column"
    )
      return scope.get(arg.expression.text)?.column;
    return literal(arg);
  }
  function visitFunction(scope: Scope, node: ts.Node) {
    if (
      !(
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node)
      ) ||
      !node.body ||
      !ts.isBlock(node.body)
    )
      return;
    const inner = new Map(scope);
    if (node.name) mask(inner, node.name);
    for (const p of node.parameters) mask(inner, p.name);
    walk(node.body.statements, inner);
  }
  // Walk statement lists only. Unknown calls and nested functions must
  // never inherit an enclosing table builder.
  function walk(
    statements: ts.NodeArray<ts.Statement>,
    scope: Scope,
    builder?: Builder,
  ) {
    for (const stmt of statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.body) {
        visitFunction(scope, stmt);
        continue;
      }
      if (ts.isVariableStatement(stmt)) {
        const list = stmt.declarationList;
        for (const decl of list.declarations) {
          mask(scope, decl.name);
          if (
            ts.isIdentifier(decl.name) &&
            decl.initializer &&
            list.flags & ts.NodeFlags.Const
          ) {
            scope.set(decl.name.text, binding(decl.initializer));
            if (decl.name.text === "up" || decl.name.text === "down")
              visitFunction(scope, decl.initializer);
          }
        }
        continue;
      }
      if (
        ts.isForOfStatement(stmt) &&
        builder &&
        ts.isBlock(stmt.statement) &&
        ts.isIdentifier(stmt.expression) &&
        ts.isVariableDeclarationList(stmt.initializer) &&
        stmt.initializer.flags & ts.NodeFlags.Const
      ) {
        const pattern = stmt.initializer.declarations[0]?.name;
        if (!pattern || !ts.isObjectBindingPattern(pattern)) continue;
        const inner = new Map(scope);
        mask(inner, pattern);
        if (inner.get(builder.name) !== scope.get(builder.name)) continue;
        if (
          pattern.elements.some(
            (el) =>
              ts.isIdentifier(el.name) &&
              el.name.text === "column" &&
              !el.propertyName &&
              !el.initializer &&
              !el.dotDotDotToken,
          )
        )
          inner.set("column", {
            loop: scope.get(stmt.expression.text)?.entries,
          });
        walk(stmt.statement.statements, inner, builder);
        continue;
      }
      if (!ts.isExpressionStatement(stmt) && !ts.isReturnStatement(stmt))
        continue;
      let expr = stmt.expression;
      if (!expr) continue;
      if (ts.isAwaitExpression(expr)) expr = expr.expression;
      if (
        (ts.isBinaryExpression(expr) &&
          expr.operatorToken.kind === ts.SyntaxKind.EqualsToken) ||
        (ts.isCallExpression(expr) &&
          ts.isPropertyAccessExpression(expr.expression) &&
          /^(?:push|pop|shift|unshift|splice|fill|copyWithin)$/.test(
            expr.expression.name.text,
          ))
      ) {
        if (
          ts.isBinaryExpression(expr) &&
          /^(?:module[.])?exports[.](up|down)$/.test(expr.left.getText(file))
        )
          visitFunction(scope, expr.right);
        let target = ts.isBinaryExpression(expr) ? expr.left : expr.expression;
        while (
          ts.isPropertyAccessExpression(target) ||
          ts.isElementAccessExpression(target)
        )
          target = target.expression;
        if (ts.isIdentifier(target)) {
          scope.get(target.text)?.list?.clear();
          scope.set(target.text, {});
          if (builder?.name === target.text) builder = undefined;
        }
        continue;
      }
      if (!ts.isCallExpression(expr)) continue;
      // A chained definition starts at the inner call (t.integer(...)).
      let call: ts.CallExpression = expr;
      while (
        ts.isPropertyAccessExpression(call.expression) &&
        ts.isCallExpression(call.expression.expression)
      )
        call = call.expression.expression;
      const fn = call.expression.getText(file);
      const args = call.arguments;
      if (callback.test(fn)) {
        const offset = args[0]?.getText(file) === "knex" ? 1 : 0;
        const table = resolve(scope, args[offset])?.name;
        const body = args.at(-1);
        if (
          !table ||
          !body ||
          !(ts.isArrowFunction(body) || ts.isFunctionExpression(body)) ||
          !ts.isBlock(body.body) ||
          body.parameters.length !== 1
        )
          continue;
        const param = body.parameters[0]!.name;
        if (!ts.isIdentifier(param)) continue;
        const inner = new Map(scope);
        if (body.name) mask(inner, body.name);
        mask(inner, param);
        const fields = args[offset + 1];
        const list =
          fn === "ensureTable" && fields && ts.isIdentifier(fields)
            ? scope.get(fields.text)?.list
            : undefined;
        walk(body.body.statements, inner, { name: param.text, table, list });
        continue;
      }
      if (!builder) continue;
      const { name, table, list } = builder;
      const arg =
        fn === "bigIntForeignKey" && args[0]?.getText(file) === name
          ? args[1]
          : ts.isPropertyAccessExpression(call.expression) &&
              call.expression.expression.getText(file) === name &&
              typed.test(call.expression.name.text)
            ? args[0]
            : undefined;
      if (!arg) continue;
      const column = resolve(scope, arg);
      if (column) record(table, column, list?.get(column.name));
      else if (ts.isIdentifier(arg))
        for (const entry of scope.get(arg.text)?.loop ?? [])
          record(table, entry, list?.get(entry.name));
    }
  }
  walk(file.statements, new Map());
}
