import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decisionsBlocking,
  decisionsInView,
  findItem,
  listMissingEvidence,
} from "../src/plan/relevance.ts";
import {
  applyPlanChanges,
  PlanError,
  parsePlan,
  planChangesSchema,
} from "../src/plan/schema.ts";
import {
  conceptView,
  entitiesView,
  journeyView,
  pipelineView,
  referencePlan,
  sequenceView,
  treeView,
  topicPlan,
} from "./planFixture.ts";

const failsWith = (pattern: RegExp) => (error: unknown) =>
  error instanceof PlanError && pattern.test(error.message);

const withViews = (...views: unknown[]) => ({ ...referencePlan, views, decisions: [] });

const message = (index: number) => ({
  id: `message-${index}`,
  label: `Message ${index}`,
  from: "browser",
  to: "api",
  status: "proposed",
});

const withMessages = (messages: unknown[]) => withViews({ ...sequenceView, messages });

const withScreens = (screens: unknown[]) => withViews({ ...journeyView, screens });

const withEndpoints = (endpoints: unknown[]) => withViews({ ...pipelineView, endpoints });

const withPieces = (pieces: unknown[]) => withViews({ ...treeView, pieces });

const withTables = (tables: unknown[], relations: unknown[] = []) =>
  withViews({ ...entitiesView, tables, relations });

const withNodes = (nodes: unknown[], links: unknown[] = []) =>
  withViews({ ...conceptView, nodes, links });

const changes = (input: unknown) => planChangesSchema.parse(input);

const [publicBook] = pipelineView.endpoints;

const numbered = (prefix: string, count: number, start = 1) =>
  Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index + start}`,
    label: `${prefix} ${index + start}`,
    status: "proposed",
  }));

const splitAdvice = "split it into two views with narrower questions";

const foldAdvice = `${splitAdvice}, or set folded: true on the items this question does not need`;

describe("parsePlan", () => {
  it("fills the defaults of items, views and decisions", () => {
    const plan = parsePlan({
      name: "plain",
      title: "Plain",
      views: [
        {
          id: "talk",
          question: "  Who asks whom?  ",
          form: "sequence",
          participants: [
            { id: "a", label: "A" },
            { id: "b", label: "B" },
          ],
          messages: [{ id: "m", label: "Ask", from: "a", to: "b" }],
        },
        {
          id: "map",
          question: "What holds what?",
          form: "concept",
          nodes: [{ id: "n", label: "Node" }],
        },
      ],
    });
    const [talk, map] = plan.views;
    assert.equal(talk?.question, "Who asks whom?");
    assert.deepEqual(talk?.form === "sequence" && talk.messages[0], {
      id: "m",
      label: "Ask",
      from: "a",
      to: "b",
      status: "existing",
      evidence: [],
    });
    assert.deepEqual(map, {
      id: "map",
      question: "What holds what?",
      form: "concept",
      direction: "down",
      areas: [],
      nodes: [{ id: "n", label: "Node", status: "existing", evidence: [] }],
      links: [],
    });
    assert.deepEqual(plan.decisions, []);
  });

  it("keeps the views in the order given", () => {
    assert.deepEqual(
      parsePlan(referencePlan).views.map((view) => view.id),
      ["exchange", "journey", "server", "page"],
    );
  });

  it("refuses a plan with no view", () => {
    assert.throws(() => parsePlan(withViews()), failsWith(/draw at least one view/));
  });

  it("orders six views by five requested topics and preserves ungrouped drawings", () => {
    const plan = parsePlan(topicPlan);
    assert.deepEqual(
      plan.views.map((v) => v.id),
      ["owners", "journey", "server", "storage", "exchange", "cancel"],
    );
    assert.deepEqual(plan.tabs, topicPlan.tabs);
    const flat = parsePlan({ ...topicPlan, tabs: undefined });
    assert.deepEqual(
      flat.views.map((v) => v.id),
      topicPlan.views.map((v) => v.id),
    );
  });

  it("rejects empty, unknown, duplicate, reserved or unassigned topic references", () => {
    const [first, ...others] = topicPlan.tabs;
    for (const tabs of [
      [],
      others,
      [first, first, ...others],
      [{ ...first, id: "overview" }, ...others],
      [{ ...first, id: "flows" }, ...others],
      [{ ...first, label: " " }, ...others],
      [{ ...first, views: [] }, ...others],
      [{ ...first, views: [{ id: "missing" }] }, ...others],
      [{ ...first, views: [{ id: "owners" }, { id: "exchange" }] }, ...others],
    ])
      assert.throws(() => parsePlan({ ...topicPlan, tabs }), PlanError);
  });

  it("refuses a question that does not end with a question mark", () => {
    assert.throws(
      () => parsePlan(withViews({ ...sequenceView, question: "Who sends what" })),
      failsWith(/write the question this view answers, ending with '\?'/),
    );
    const japanese = parsePlan(withViews({ ...sequenceView, question: "誰が何を送る？" }));
    assert.equal(japanese.views[0]?.question, "誰が何を送る？");
  });

  it("refuses a question longer than 80 characters", () => {
    assert.throws(
      () => parsePlan(withViews({ ...sequenceView, question: `${"W".repeat(80)}?` })),
      failsWith(/keep the question to 80 characters; a longer one asks two things, so split it into two views/),
    );
    const longest = `${"W".repeat(79)}?`;
    assert.equal(
      parsePlan(withViews({ ...sequenceView, question: longest })).views[0]?.question,
      longest,
    );
  });

  it("refuses 'overview' as a view id", () => {
    assert.throws(
      () => parsePlan(withViews({ ...sequenceView, id: "overview" })),
      failsWith(/'overview' is the plan's own first tab; pick another view id/),
    );
  });

  it("refuses a view id used twice", () => {
    assert.throws(
      () => parsePlan(withViews(sequenceView, { ...conceptView, id: "exchange" })),
      failsWith(/^view id 'exchange' is used more than once$/),
    );
  });

  it("refuses a label longer than 40 characters", () => {
    assert.throws(
      () => parsePlan(withMessages([{ ...message(1), label: "x".repeat(41) }])),
      failsWith(/keep labels to 40 characters; move the rest into description/),
    );
  });

  it("refuses a label that reads like a question", () => {
    assert.throws(
      () => parsePlan(withMessages([{ ...message(1), label: "Which key?" }])),
      failsWith(/this reads like a question; put it in decisions and point blocks at the item it blocks/),
    );
  });

  it("refuses a label that starts with a number", () => {
    for (const label of ["1. Book", "2) Book", "③ Book"]) {
      assert.throws(
        () => parsePlan(withMessages([{ ...message(1), label }])),
        failsWith(/drop the leading number; array order numbers it/),
      );
    }
  });

  it("refuses a payload longer than 40 characters", () => {
    assert.throws(
      () => parsePlan(withMessages([{ ...message(1), payload: "x".repeat(41) }])),
      failsWith(/keep payloads to 40 characters/),
    );
  });

  it("refuses more than 6 participants", () => {
    const participants = Array.from({ length: 7 }, (_, index) => ({
      id: `p${index}`,
      label: `P${index}`,
    }));
    assert.throws(
      () => parsePlan(withViews({ ...sequenceView, participants, messages: [] })),
      failsWith(/draw at most 6 participants; split the exchange into two views/),
    );
  });

  it("refuses a message to a participant that does not exist", () => {
    assert.throws(
      () => parsePlan(withMessages([{ ...message(1), to: "ghost" }])),
      failsWith(/^message 'message-1' points to unknown participant 'ghost'$/),
    );
  });

  it("refuses a node in an unknown area and a link to an unknown node", () => {
    const [first, second] = conceptView.nodes;
    assert.throws(
      () => parsePlan(withNodes([{ ...first, area: "ghost" }, second])),
      failsWith(/^node 'visitor-uuid' sits in unknown area 'ghost'$/),
    );
    assert.throws(
      () =>
        parsePlan(
          withNodes(conceptView.nodes, [{ ...conceptView.links[0], to: "ghost" }]),
        ),
      failsWith(/^link 'keeps-uuid' points to unknown node 'ghost'$/),
    );
  });

  it("refuses a screen or a failure that returns to an unknown screen", () => {
    const screens = journeyView.screens.map((entry) =>
      entry.id === "finished" ? { ...entry, returnsTo: "ghost" } : entry,
    );
    assert.throws(
      () => parsePlan(withScreens(screens)),
      failsWith(/^screen 'finished' returns to unknown screen 'ghost'$/),
    );
    const failing = journeyView.screens.map((entry) =>
      entry.id === "call"
        ? { ...entry, failures: [{ ...entry.failures?.[0], returnsTo: "ghost" }] }
        : entry,
    );
    assert.throws(
      () => parsePlan(withScreens(failing)),
      failsWith(/^failure 'call-failed' returns to unknown screen 'ghost'$/),
    );
  });

  it("refuses a step that reuses an unknown flow", () => {
    const steps = publicBook?.steps.map((step) =>
      step.id === "reserve-step" ? { ...step, reuses: "ghost" } : step,
    );
    assert.throws(
      () => parsePlan(withEndpoints([{ ...publicBook, steps }])),
      failsWith(/^step 'reserve-step' reuses unknown flow 'ghost'$/),
    );
  });

  it("refuses a path longer than 60 characters", () => {
    assert.throws(
      () => parsePlan(withEndpoints([{ ...publicBook, path: `/${"x".repeat(60)}` }])),
      failsWith(/keep paths to 60 characters/),
    );
  });

  it("refuses a piece under an unknown parent", () => {
    const pieces = treeView.pieces.map((entry) =>
      entry.id === "booking-form" ? { ...entry, parent: "ghost" } : entry,
    );
    assert.throws(
      () => parsePlan(withPieces(pieces)),
      failsWith(/^piece 'booking-form' has unknown parent 'ghost'$/),
    );
  });

  it("refuses pieces that are their own ancestors", () => {
    const pieces = [
      { id: "piece-1", label: "Piece 1", kind: "component", parent: "piece-2" },
      { id: "piece-2", label: "Piece 2", kind: "component", parent: "piece-1" },
    ];
    assert.throws(
      () => parsePlan(withPieces(pieces)),
      failsWith(/^piece 'piece-1' is its own ancestor\npiece 'piece-2' is its own ancestor$/),
    );
  });

  it("refuses a relation to an unknown table", () => {
    const relations = entitiesView.relations.map((entry) =>
      entry.id === "booking-session" ? { ...entry, to: "ghost" } : entry,
    );
    assert.throws(
      () => parsePlan(withTables(entitiesView.tables, relations)),
      failsWith(/^relation 'booking-session' points to unknown table 'ghost'$/),
    );
  });

  it("refuses a field type longer than 24 characters", () => {
    const tables = [
      {
        id: "table-1",
        label: "notes",
        status: "proposed",
        fields: [{ id: "field-1", label: "note", type: "x".repeat(25), status: "proposed" }],
      },
    ];
    assert.throws(
      () => parsePlan(withTables(tables)),
      failsWith(/keep types to 24 characters/),
    );
  });

  it("refuses a decision that blocks an unknown item", () => {
    assert.throws(
      () =>
        parsePlan({
          ...referencePlan,
          decisions: [{ id: "q", text: "Which?", blocks: ["ghost"] }],
        }),
      failsWith(/^decision 'q' blocks unknown item 'ghost'$/),
    );
  });

  it("refuses an id used twice, across views and decisions", () => {
    assert.throws(
      () => parsePlan(withViews(sequenceView, { ...conceptView, nodes: [{ id: "book", label: "Book" }], links: [] })),
      failsWith(/^id 'book' is used more than once$/),
    );
    assert.throws(
      () =>
        parsePlan({
          ...referencePlan,
          decisions: [{ id: "book", text: "Which?", blocks: ["book"] }],
        }),
      failsWith(/^id 'book' is used more than once$/),
    );
  });

  it("reports every reference problem at once", () => {
    assert.throws(
      () =>
        parsePlan({
          ...withMessages([{ ...message(1), from: "ghost", to: "nobody" }]),
          decisions: [{ id: "q", text: "Which?", blocks: ["missing"] }],
        }),
      (error: unknown) =>
        error instanceof PlanError && error.message.split("\n").length === 3,
    );
  });
});

describe("parsePlan: twelve items a view", () => {
  it("tells a sequence with more than 12 messages to split", () => {
    const messages = numbered("message", 13).map((entry) => ({
      ...entry,
      from: "browser",
      to: "api",
    }));
    assert.throws(
      () => parsePlan(withMessages(messages)),
      failsWith(
        new RegExp(
          `^view 'exchange' \\(Who sends what when a visitor books\\?\\) shows 13 items at once and the limit is 12: ${splitAdvice}\\. Shown now: message-1, message-2, .*message-13$`,
        ),
      ),
    );
    const twelve = parsePlan(withMessages(messages.slice(0, 12)));
    assert.equal(twelve.views[0]?.form === "sequence" && twelve.views[0].messages.length, 12);
  });

  it("tells a concept with more than 12 nodes to split", () => {
    assert.throws(
      () => parsePlan(withNodes(numbered("node", 13))),
      failsWith(
        new RegExp(`^view 'owners' .* shows 13 items at once and the limit is 12: ${splitAdvice}\\. Shown now: node-1, .*node-13$`),
      ),
    );
    assert.doesNotThrow(() => parsePlan(withNodes(numbered("node", 12))));
  });

  it("tells a journey with more than 12 items to split or fold", () => {
    assert.throws(
      () => parsePlan(withScreens(numbered("screen", 13))),
      failsWith(
        new RegExp(`^view 'journey' .* shows 13 items at once and the limit is 12: ${foldAdvice}\\. Shown now: screen-1, .*screen-13$`),
      ),
    );
  });

  it("tells a pipeline with more than 12 items to split or fold", () => {
    const endpoint = { ...publicBook, steps: numbered("step", 12) };
    assert.throws(
      () => parsePlan(withEndpoints([endpoint])),
      failsWith(
        new RegExp(`^view 'server' .* shows 13 items at once and the limit is 12: ${foldAdvice}\\. Shown now: public-book, step-1, .*step-12$`),
      ),
    );
  });

  it("tells a tree with more than 12 pieces to split or fold", () => {
    const pieces = numbered("piece", 13).map((entry) => ({ ...entry, kind: "component" }));
    assert.throws(
      () => parsePlan(withPieces(pieces)),
      failsWith(
        new RegExp(`^view 'page' .* shows 13 items at once and the limit is 12: ${foldAdvice}\\. Shown now: piece-1, .*piece-13$`),
      ),
    );
  });

  it("tells an entities view with more than 12 tables and relations to split or fold", () => {
    const relations = [1, 2].map((index) => ({
      id: `relation-${index}`,
      label: "points to",
      from: `table-${index}`,
      to: `table-${index + 1}`,
      status: "proposed",
    }));
    assert.throws(
      () => parsePlan(withTables(numbered("table", 11), relations)),
      failsWith(
        new RegExp(`^view 'storage' .* shows 13 items at once and the limit is 12: ${foldAdvice}\\. Shown now: table-1, .*table-11, relation-1, relation-2$`),
      ),
    );
  });

  it("leaves the fields of a table out of the limit", () => {
    const fields = numbered("field", 20);
    const parsed = parsePlan(withTables([{ ...numbered("table", 1)[0], fields }]));
    const [storage] = parsed.views;
    assert.equal(storage?.form === "entities" && storage.tables[0]?.fields.length, 20);
  });

  it("counts a run of folded items as one", () => {
    const folded = Array.from({ length: 20 }, (_, index) => ({
      id: `old-${index}`,
      label: `Old ${index}`,
      folded: true,
      evidence: [`web/src/pages/old-${index}.tsx:1`],
    }));
    const [journey] = parsePlan(withScreens([...folded, ...numbered("screen", 11)])).views;
    assert.equal(journey?.form === "journey" && journey.screens.length, 31);
  });

  it("counts a folded item a decision blocks, because it is never folded", () => {
    const folded = [0, 1].map((index) => ({
      id: `old-${index}`,
      label: `Old ${index}`,
      folded: true,
      evidence: [`web/src/pages/old-${index}.tsx:1`],
    }));
    const screens = [...folded, ...numbered("screen", 11)];
    assert.doesNotThrow(() => parsePlan(withScreens(screens)));
    assert.throws(
      () =>
        parsePlan({
          ...withScreens(screens),
          decisions: [{ id: "keep", text: "Keep it?", blocks: ["old-0"] }],
        }),
      failsWith(/shows 13 items at once .* Shown now: old-0, old-1, screen-1, /),
    );
  });
});

describe("applyPlanChanges", () => {
  const plan = parsePlan(referencePlan);
  const quietDecisions = plan.decisions.filter((decision) =>
    ["pool", "camera"].includes(decision.id),
  );

  it("keeps the views and decisions a change does not name", () => {
    const changed = applyPlanChanges(plan, changes({ name: plan.name, title: "Renamed" }));
    assert.equal(changed.title, "Renamed");
    assert.deepEqual(changed.views, plan.views);
    assert.deepEqual(changed.decisions, plan.decisions);
    assert.equal(changed.summary, plan.summary);
  });

  it("replaces a view with the same id where it stands", () => {
    const changed = applyPlanChanges(
      plan,
      changes({
        name: plan.name,
        views: [{ ...sequenceView, messages: [message(1)] }],
        decisions: quietDecisions,
      }),
    );
    assert.deepEqual(
      changed.views.map((view) => view.id),
      ["exchange", "journey", "server", "page"],
    );
    const [exchange] = changed.views;
    assert.deepEqual(
      exchange?.form === "sequence" && exchange.messages.map((entry) => entry.id),
      ["message-1"],
    );
    assert.deepEqual(changed.views.slice(1), plan.views.slice(1));
  });

  it("removes a view and adds a new one at the end", () => {
    const changed = applyPlanChanges(
      plan,
      changes({ name: plan.name, removeViews: ["page"], views: [conceptView] }),
    );
    assert.deepEqual(
      changed.views.map((view) => view.id),
      ["exchange", "journey", "server", "owners"],
    );
  });

  it("adds and reorders topics without replacing drawings or losing decisions", () => {
    const grouped = parsePlan(topicPlan);
    const tabs = [
      { id: "ui", label: "UI", views: [{ id: treeView.id }] },
      ...topicPlan.tabs.toReversed(),
    ];
    const updated = applyPlanChanges(
      grouped,
      changes({ name: grouped.name, views: [treeView], tabs }),
    );
    assert.deepEqual(
      updated.views.slice(0, 3).map((v) => v.id),
      ["page", "exchange", "cancel"],
    );
    assert.deepEqual(updated.decisions, grouped.decisions);
    assert.deepEqual(updated.views[1], grouped.views[4]);
    assert.deepEqual(grouped.tabs, topicPlan.tabs);
    assert.deepEqual(
      applyPlanChanges(updated, changes({ name: updated.name, title: "New title" })).tabs,
      tabs,
    );
    assert.throws(
      () => applyPlanChanges(grouped, changes({ name: grouped.name, views: [treeView] })),
      failsWith(/needs a tab/),
    );
  });

  it("refuses to remove a view the plan does not have", () => {
    assert.throws(
      () => applyPlanChanges(plan, changes({ name: plan.name, removeViews: ["ghost", "page"] })),
      failsWith(/^there is no view 'ghost' to remove$/),
    );
  });

  it("refuses to remove every view", () => {
    assert.throws(
      () =>
        applyPlanChanges(
          plan,
          changes({
            name: plan.name,
            removeViews: ["exchange", "journey", "server", "page"],
            decisions: [],
          }),
        ),
      failsWith(/draw at least one view/),
    );
  });

  it("refuses to remove a view whose items a decision still blocks", () => {
    assert.throws(
      () => applyPlanChanges(plan, changes({ name: plan.name, removeViews: ["exchange"] })),
      failsWith(/^decision 'agents' blocks unknown item 'reserve'\ndecision 'limit' blocks unknown item 'book'/),
    );
  });

  it("checks the result like a new plan", () => {
    assert.throws(
      () =>
        applyPlanChanges(
          plan,
          changes({
            name: plan.name,
            decisions: [{ id: "q", text: "Which?", blocks: ["ghost"] }],
          }),
        ),
      failsWith(/^decision 'q' blocks unknown item 'ghost'$/),
    );
  });
});

describe("relevance", () => {
  const plan = parsePlan(referencePlan);

  it("names the existing and changed items that cite nothing", () => {
    assert.deepEqual(listMissingEvidence(plan), []);
    const bare = parsePlan(
      withMessages([
        { ...message(1), status: "existing" },
        { ...message(2), status: "changed" },
        message(3),
      ]),
    );
    assert.deepEqual(listMissingEvidence(bare), ["message-1", "message-2"]);
  });

  it("finds an item and the view it is drawn in", () => {
    assert.equal(findItem(plan, "lock")?.view.id, "exchange");
    assert.equal(findItem(plan, "lock")?.item.label, "Lock the visitor");
    assert.equal(findItem(plan, "pick-agent")?.view.id, "server");
    assert.equal(findItem(plan, "call-failed")?.view.id, "journey");
    assert.equal(findItem(plan, "ghost"), undefined);
  });

  it("numbers the decisions that block an item by their order", () => {
    assert.deepEqual(
      decisionsBlocking(plan, "lock").map(({ decision, number }) => [decision.id, number]),
      [["limit", 2]],
    );
    assert.deepEqual(decisionsBlocking(plan, "answer"), []);
  });

  it("lists every decision on the overview and the blocking ones in a view", () => {
    const idsIn = (viewId: string) =>
      decisionsInView(plan, viewId).map((decision) => decision.id);
    assert.deepEqual(idsIn("overview"), ["agents", "limit", "pool", "camera"]);
    assert.deepEqual(idsIn("exchange"), ["agents", "limit"]);
    assert.deepEqual(idsIn("server"), ["pool"]);
    assert.deepEqual(idsIn("journey"), ["camera"]);
    assert.deepEqual(idsIn("page"), []);
    assert.deepEqual(idsIn("ghost"), []);
  });
});
