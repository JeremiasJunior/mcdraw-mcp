import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DiagramError, parseDiagram } from "../src/diagram/schema.ts";

const base = {
  name: "brand-cms",
  title: "Brand CMS",
  groups: [{ id: "data", label: "Database" }],
  nodes: [
    { id: "brand", label: "Brand", kind: "entity", group: "data" },
    { id: "store", label: "Store", kind: "entity", group: "data" },
    { id: "menu", label: "Brand menu", status: "proposed" },
  ],
  edges: [
    { from: "brand", to: "store" },
    { from: "menu", to: "brand", status: "proposed" },
  ],
};

const failsWith = (message: string) => (error: unknown) =>
  error instanceof DiagramError && error.message === message;

describe("parseDiagram", () => {
  it("fills defaults and gives edges ids from their ends", () => {
    const diagram = parseDiagram(base);
    assert.equal(diagram.direction, "down");
    assert.deepEqual(
      diagram.edges.map((edge) => edge.id),
      ["brand-to-store", "menu-to-brand"],
    );
    assert.equal(diagram.nodes[2]?.kind, "concept");
    assert.equal(diagram.nodes[0]?.status, "existing");
    assert.deepEqual(diagram.nodes[0]?.fields, []);
  });

  it("numbers a second edge between the same nodes", () => {
    const diagram = parseDiagram({
      ...base,
      edges: [...base.edges, { from: "brand", to: "store", label: "owns" }],
    });
    assert.deepEqual(
      diagram.edges.map((edge) => edge.id),
      ["brand-to-store", "menu-to-brand", "brand-to-store-2"],
    );
  });

  it("rejects a node id used twice", () => {
    assert.throws(
      () =>
        parseDiagram({
          ...base,
          nodes: [...base.nodes, { id: "brand", label: "Again" }],
        }),
      failsWith("node id 'brand' is used more than once"),
    );
  });

  it("rejects a node in a group that does not exist", () => {
    assert.throws(
      () =>
        parseDiagram({
          ...base,
          nodes: [{ id: "brand", label: "Brand", group: "missing" }],
          edges: [],
        }),
      failsWith("node 'brand' is in unknown group 'missing'"),
    );
  });

  it("rejects an edge to a node that does not exist", () => {
    assert.throws(
      () => parseDiagram({ ...base, edges: [{ from: "brand", to: "ghost" }] }),
      failsWith("edge 'brand-to-ghost' points to unknown node 'ghost'"),
    );
  });

  it("reports every problem at once", () => {
    assert.throws(
      () =>
        parseDiagram({
          ...base,
          groups: [...base.groups, { id: "data", label: "Twice" }],
          edges: [{ from: "ghost", to: "brand" }],
        }),
      failsWith(
        [
          "group id 'data' is used more than once",
          "edge 'ghost-to-brand' points to unknown node 'ghost'",
        ].join("\n"),
      ),
    );
  });

  it("rejects input that breaks the schema with the field path", () => {
    assert.throws(
      () => parseDiagram({ ...base, name: "Brand CMS" }),
      (error: unknown) =>
        error instanceof DiagramError && error.message.includes("name"),
    );
    assert.throws(
      () => parseDiagram({ ...base, nodes: [] }),
      (error: unknown) =>
        error instanceof DiagramError && error.message.includes("nodes"),
    );
  });
});
