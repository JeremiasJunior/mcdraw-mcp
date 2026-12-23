import {
  collapseEntities,
  collapseJourney,
  collapsePipeline,
  collapseTree,
  type Entry,
  entryIds,
  noGroups,
} from "./collapse.ts";
import type {
  EntitiesView,
  Item,
  JourneyView,
  Piece,
  PipelineView,
  Plan,
  PlanView,
} from "./schema.ts";
import { overviewId } from "./views.ts";

export const visibleLimit = 12;

const splitAdvice = "split it into two views with narrower questions";

const foldAdvice = `${splitAdvice}, or set folded: true on the items this question does not need`;

const journeyItems = (view: JourneyView): Item[] =>
  view.screens.flatMap((screen) => [screen, ...screen.failures]);

const pipelineSteps = (view: PipelineView): Item[] => [
  ...view.endpoints.flatMap((endpoint) => endpoint.steps),
  ...view.flows.flatMap((flow) => flow.steps),
];

const entitiesItems = (view: EntitiesView): Item[] => [
  ...view.tables.flatMap((table) => [table, ...table.fields]),
  ...view.relations,
];

const viewItems = (view: PlanView): Item[] => {
  switch (view.form) {
    case "concept":
      return [...view.nodes, ...view.links];
    case "journey":
      return journeyItems(view);
    case "pipeline":
      return [
        ...view.endpoints.flatMap((endpoint) => [endpoint, ...endpoint.steps]),
        ...view.flows.flatMap((flow) => [flow, ...flow.steps]),
      ];
    case "tree":
      return view.pieces;
    case "sequence":
      return [...view.participants, ...view.messages];
    case "entities":
      return entitiesItems(view);
  }
};

export const listItems = (plan: Plan) =>
  plan.views.flatMap((view) => viewItems(view).map((item) => ({ view, item })));

export const listMissingEvidence = (plan: Plan) =>
  listItems(plan)
    .filter(({ item }) => item.status !== "proposed" && item.evidence.length === 0)
    .map(({ item }) => item.id);

export const findItem = (plan: Plan, id: string) =>
  listItems(plan).find(({ item }) => item.id === id);

export const findView = (plan: Plan, id: string) =>
  plan.views.find((view) => view.id === id);

export const decisionsBlocking = (plan: Plan, id: string) =>
  plan.decisions.flatMap((decision, index) =>
    decision.blocks.includes(id) ? [{ decision, number: index + 1 }] : [],
  );

export const decisionsInView = (plan: Plan, viewId: string) => {
  const view = findView(plan, viewId);
  if (!view) {
    return viewId === overviewId ? plan.decisions : [];
  }
  const ids = new Set(viewItems(view).map((item) => item.id));
  return plan.decisions.filter((decision) =>
    decision.blocks.some((id) => ids.has(id)),
  );
};

export const countedItems = (view: PlanView): Item[] => {
  switch (view.form) {
    case "pipeline":
      return pipelineSteps(view);
    case "sequence":
      return view.messages;
    default:
      return viewItems(view);
  }
};

const visibleIds = (plan: Plan, view: PlanView): string[] => {
  switch (view.form) {
    case "concept":
      return view.nodes.map((node) => node.id);
    case "journey":
      return entryIds(collapseJourney(plan, view, noGroups), (screen) => [
        screen.id,
        ...screen.failures.map((failure) => failure.id),
      ]);
    case "pipeline": {
      const { endpoints, stepsOf, flowOf } = collapsePipeline(plan, view, noGroups);
      return entryIds(endpoints, (endpoint) => [
        endpoint.id,
        ...entryIds(stepsOf(endpoint), (step) => {
          const reused = flowOf(step);
          return reused
            ? [step.id, reused.flow.id, ...entryIds(reused.steps, (flowStep) => [flowStep.id])]
            : [step.id];
        }),
      ]);
    }
    case "tree": {
      const { roots, childrenOf } = collapseTree(plan, view, noGroups);
      const treeIds = (entries: Entry<Piece>[]): string[] =>
        entryIds(entries, (piece) => [piece.id, ...treeIds(childrenOf(piece))]);
      return treeIds(roots);
    }
    case "sequence":
      return view.messages.map((message) => message.id);
    case "entities": {
      const { tables, relations } = collapseEntities(plan, view, noGroups);
      return [
        ...entryIds(tables, (table) => [table.id]),
        ...relations.map((relation) => relation.id),
      ];
    }
  }
};

export const checkVisibleLimit = (plan: Plan) =>
  plan.views.flatMap((view) => {
    const visible = visibleIds(plan, view);
    if (visible.length <= visibleLimit) {
      return [];
    }
    const advice =
      view.form === "concept" || view.form === "sequence" ? splitAdvice : foldAdvice;
    return [
      `view '${view.id}' (${view.question}) shows ${visible.length} items at once and the limit is ${visibleLimit}: ${advice}. Shown now: ${visible.join(", ")}`,
    ];
  });
