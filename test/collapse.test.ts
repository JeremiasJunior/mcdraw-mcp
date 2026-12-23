import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  collapseEntities,
  collapseJourney,
  collapsePipeline,
  collapseTree,
  type Entry,
  noGroups,
} from "../src/plan/collapse.ts";
import { type Item, type Piece, type Plan, parsePlan } from "../src/plan/schema.ts";
import {
  journeyView,
  pipelineView,
  referencePlan,
  storagePlan,
  treeView,
} from "./planFixture.ts";

const plan = parsePlan(referencePlan);

const shapeOf = <T extends Item>(entries: Entry<T>[]) =>
  entries.map((entry) =>
    entry.kind === "item"
      ? entry.item.id
      : `${entry.id} [${entry.items.map((item) => item.id).join(" ")}]${entry.isExpanded ? " open" : ""}`,
  );

const viewNamed = (input: Plan, id: string) => {
  const view = input.views.find((candidate) => candidate.id === id);
  assert.ok(view, `no view '${id}'`);
  return view;
};

const screensOf = (input: Plan, expanded = noGroups) => {
  const journey = viewNamed(input, "journey");
  assert.ok(journey.form === "journey");
  return shapeOf(collapseJourney(input, journey, expanded));
};

const pipelineOf = (input: Plan, expanded = noGroups) => {
  const pipeline = viewNamed(input, "server");
  assert.ok(pipeline.form === "pipeline");
  return { pipeline, ...collapsePipeline(input, pipeline, expanded) };
};

const stepOf = (input: Plan, id: string) => {
  const step = pipelineOf(input)
    .pipeline.endpoints.flatMap((endpoint) => endpoint.steps)
    .find((candidate) => candidate.id === id);
  assert.ok(step, `no step '${id}'`);
  return step;
};

const treeOf = (input: Plan, expanded = noGroups) => {
  const tree = viewNamed(input, "page");
  assert.ok(tree.form === "tree");
  const { roots, childrenOf } = collapseTree(input, tree, expanded);
  const shapeOfTree = (entries: Entry<Piece>[]): unknown[] =>
    entries.map((entry) => {
      const children = entry.kind === "item" ? shapeOfTree(childrenOf(entry.item)) : [];
      const [shape] = shapeOf([entry]);
      return children.length > 0 ? { [String(shape)]: children } : shape;
    });
  return shapeOfTree(roots);
};

const entitiesOf = (input: Plan, expanded = noGroups) => {
  const entities = viewNamed(input, "storage");
  assert.ok(entities.form === "entities");
  const { tables, fieldsOf, relations } = collapseEntities(input, entities, expanded);
  return {
    tables: shapeOf(tables),
    fields: Object.fromEntries(
      tables.flatMap((entry) =>
        entry.kind === "item" ? [[entry.item.id, shapeOf(fieldsOf(entry.item))]] : [],
      ),
    ),
    relations: relations.map((relation) => relation.id),
  };
};

const blocking = (base: object, ...blocks: string[]) =>
  parsePlan({ ...base, decisions: [{ id: "open", text: "Which one?", blocks }] });

const withJourney = (screens: unknown[]) =>
  parsePlan({ ...referencePlan, views: [{ ...journeyView, screens }], decisions: [] });

const withReturn = (target: string) =>
  withJourney(
    journeyView.screens.map((screen) =>
      screen.id === "finished" ? { ...screen, returnsTo: target } : screen,
    ),
  );

describe("collapseJourney", () => {
  it("folds a run of folded screens into one group", () => {
    assert.deepEqual(screensOf(plan), [
      "screens:landing [landing pricing signup]",
      "booking",
      "connecting",
      "call",
      "finished",
    ]);
  });

  it("shows a folded screen that a shown screen returns to", () => {
    assert.deepEqual(screensOf(withReturn("signup")).slice(0, 2), [
      "screens:landing [landing pricing]",
      "signup",
    ]);
  });

  it("draws a run of one folded screen as the screen itself", () => {
    assert.deepEqual(screensOf(withReturn("pricing")).slice(0, 3), [
      "landing",
      "pricing",
      "signup",
    ]);
  });

  it("never folds a screen a decision blocks", () => {
    const blocked = blocking(
      { ...referencePlan, views: [journeyView] },
      "pricing",
    );
    assert.deepEqual(screensOf(blocked).slice(0, 3), ["landing", "pricing", "signup"]);
  });

  it("shows a folded screen whose failure a decision blocks", () => {
    const screens = journeyView.screens.map((screen) =>
      screen.id === "signup"
        ? { ...screen, failures: [{ id: "email-taken", label: "Email taken" }] }
        : screen,
    );
    const blocked = blocking(
      { ...referencePlan, views: [{ ...journeyView, screens }] },
      "email-taken",
    );
    assert.deepEqual(screensOf(blocked).slice(0, 2), [
      "screens:landing [landing pricing]",
      "signup",
    ]);
  });

  it("opens the groups it is given", () => {
    assert.equal(
      screensOf(plan, new Set(["screens:landing"]))[0],
      "screens:landing [landing pricing signup] open",
    );
  });
});

describe("collapsePipeline", () => {
  it("folds the folded endpoints and keeps every step of the new one", () => {
    const { pipeline, endpoints, stepsOf } = pipelineOf(plan);
    assert.deepEqual(shapeOf(endpoints), [
      "public-book",
      "endpoints:list-sessions [list-sessions show-session]",
    ]);
    const [publicBook] = pipeline.endpoints;
    assert.ok(publicBook);
    assert.deepEqual(shapeOf(stepsOf(publicBook)), [
      "limit-ip",
      "validate",
      "read-key",
      "reserve-step",
      "respond",
    ]);
  });

  it("shows the step of a reused flow that a decision blocks, between two groups", () => {
    const reused = pipelineOf(plan).flowOf(stepOf(plan, "reserve-step"));
    assert.equal(reused?.flow.id, "reservation");
    assert.equal(reused?.isBlocked, true);
    assert.deepEqual(shapeOf(reused?.steps ?? []), [
      "flow:reserve-step:lock-user [lock-user reuse-pending]",
      "pick-agent",
      "flow:reserve-step:create-session [create-session make-nonce save-booking notify-vendor return-session]",
    ]);
  });

  it("folds a reused flow no decision blocks into one group", () => {
    const quiet = parsePlan({
      ...referencePlan,
      decisions: referencePlan.decisions.filter((decision) => decision.id !== "pool"),
    });
    const reused = pipelineOf(quiet).flowOf(stepOf(quiet, "reserve-step"));
    assert.equal(reused?.isBlocked, false);
    assert.deepEqual(shapeOf(reused?.steps ?? []), [
      "flow:reserve-step:lock-user [lock-user reuse-pending pick-agent create-session make-nonce save-booking notify-vendor return-session]",
    ]);
  });

  it("returns no flow for a step that reuses none", () => {
    assert.equal(pipelineOf(plan).flowOf(stepOf(plan, "respond")), undefined);
  });

  it("shows a folded endpoint whose step runs a blocked flow", () => {
    const [, listSessions, showSession] = pipelineView.endpoints;
    const reusing = blocking(
      {
        ...referencePlan,
        views: [
          {
            ...pipelineView,
            endpoints: [
              {
                ...listSessions,
                steps: listSessions?.steps.map((step) => ({ ...step, reuses: "reservation" })),
              },
              showSession,
              {
                ...showSession,
                id: "delete-session",
                method: "DELETE",
                steps: [
                  {
                    id: "drop-session",
                    label: "Drop the session",
                    folded: true,
                    evidence: ["api/src/sessions.ts:40"],
                  },
                ],
              },
            ],
          },
        ],
      },
      "pick-agent",
    );
    assert.deepEqual(shapeOf(pipelineOf(reusing).endpoints), [
      "list-sessions",
      "endpoints:show-session [show-session delete-session]",
    ]);
  });
});

describe("collapseTree", () => {
  it("folds a run of folded siblings and keeps the pieces the question needs", () => {
    assert.deepEqual(treeOf(plan), [
      {
        "book-route": [
          "pieces:page-layout [page-layout site-header site-footer]",
          { "booking-form": [{ "use-booking": ["sessions-client"] }] },
          { "call-frame": ["call-url"] },
        ],
      },
    ]);
  });

  it("draws a lone folded piece as the piece itself", () => {
    const quiet = parsePlan({
      ...referencePlan,
      views: [
        {
          ...treeView,
          pieces: treeView.pieces.filter(
            (piece) => piece.id === "book-route" || piece.id === "page-layout",
          ),
        },
      ],
      decisions: [],
    });
    assert.deepEqual(treeOf(quiet), [{ "book-route": ["page-layout"] }]);
  });

  it("shows a folded piece that holds a blocked piece, and the blocked piece", () => {
    const pieces = [
      ...treeView.pieces,
      {
        id: "header-logo",
        label: "Header logo",
        kind: "component",
        parent: "site-header",
        folded: true,
        evidence: ["web/src/Logo.tsx:1"],
      },
    ];
    const blocked = blocking(
      { ...referencePlan, views: [{ ...treeView, pieces }] },
      "header-logo",
    );
    const [route] = treeOf(blocked) as Record<string, unknown[]>[];
    assert.deepEqual(route?.["book-route"]?.slice(0, 3), [
      "page-layout",
      { "site-header": ["header-logo"] },
      "site-footer",
    ]);
  });

  it("opens the groups it is given", () => {
    const [route] = treeOf(plan, new Set(["pieces:page-layout"])) as Record<string, unknown[]>[];
    assert.equal(
      route?.["book-route"]?.[0],
      "pieces:page-layout [page-layout site-header site-footer] open",
    );
  });
});

describe("collapseEntities", () => {
  const storage = parsePlan(storagePlan);

  it("folds the folded tables and fields, and draws only relations between drawn tables", () => {
    assert.deepEqual(entitiesOf(storage), {
      tables: [
        "sessions-table",
        "bookings-table",
        "tables:users-table [users-table agents-table lessons-table]",
      ],
      fields: {
        "sessions-table": [
          "fields:sessions-id [sessions-id sessions-user sessions-agent]",
          "sessions-visitor",
          "sessions-public",
        ],
        "bookings-table": ["bookings-id", "bookings-ip", "bookings-session", "bookings-created"],
      },
      relations: ["booking-session"],
    });
  });

  it("shows a folded table at the end of a relation a decision blocks", () => {
    const { tables, relations } = entitiesOf(blocking(storagePlan, "session-user"));
    assert.deepEqual(tables, [
      "sessions-table",
      "bookings-table",
      "users-table",
      "tables:agents-table [agents-table lessons-table]",
    ]);
    assert.deepEqual(relations, ["booking-session", "session-user"]);
  });

  it("shows a folded table and field when a decision blocks the field", () => {
    const { tables, fields } = entitiesOf(blocking(storagePlan, "agents-pool"));
    assert.deepEqual(tables, [
      "sessions-table",
      "bookings-table",
      "users-table",
      "agents-table",
      "lessons-table",
    ]);
    assert.deepEqual(fields["agents-table"], ["agents-id", "agents-pool"]);
    assert.deepEqual(fields["users-table"], ["fields:users-id [users-id users-email]"]);
  });

  it("draws the relations between the tables of an opened group", () => {
    const { tables, relations } = entitiesOf(storage, new Set(["tables:users-table"]));
    assert.equal(tables.at(-1), "tables:users-table [users-table agents-table lessons-table] open");
    assert.deepEqual(relations, ["booking-session", "session-user", "session-agent", "lesson-agent"]);
  });
});
