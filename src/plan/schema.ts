import { z } from "zod";
import {
  diagramNameSchema,
  evidenceSchema,
  identifier,
} from "../diagram/schema.ts";
import type { Origin } from "../protocol.ts";
import { checkVisibleLimit, listItems } from "./relevance.ts";
import { overviewId } from "./views.ts";

const labelLimit = 40;
const questionLimit = 80;

const labelSchema = z
  .string()
  .min(1)
  .max(labelLimit, "keep labels to 40 characters; move the rest into description")
  .refine(
    (label) => !/[?？]\s*$/.test(label),
    "this reads like a question; put it in decisions and point blocks at the item it blocks",
  )
  .refine(
    (label) => !/^\s*(\d+\s*[.):·-]|[①-⑳])/.test(label),
    "drop the leading number; array order numbers it",
  );

const itemStatusSchema = z
  .enum(["existing", "changed", "proposed"])
  .default("existing")
  .describe(
    "existing: in the code today, unchanged; changed: in the code, and the plan changes it; proposed: the plan adds it",
  );

const itemShape = {
  id: identifier.describe("Unique across the whole plan"),
  label: labelSchema.describe("A short name; the detail goes in description"),
  description: z
    .string()
    .min(1)
    .optional()
    .describe("Shown when the user selects the item"),
  status: itemStatusSchema,
  evidence: z
    .array(evidenceSchema)
    .default([])
    .describe("Where an existing or changed item lives in the code"),
};

const foldableShape = {
  ...itemShape,
  folded: z
    .boolean()
    .default(false)
    .describe(
      "Draws the item inside a '+N more' group the user opens; for items the question does not need. A blocked item is never folded",
    ),
};

const viewShape = {
  id: identifier
    .refine(
      (id) => id !== overviewId,
      "'overview' is the plan's own first tab; pick another view id",
    )
    .describe("Unique among the views"),
  question: z
    .string()
    .trim()
    .min(1)
    .max(
      questionLimit,
      "keep the question to 80 characters; a longer one asks two things, so split it into two views",
    )
    .refine(
      (question) => /[?？]$/.test(question),
      "write the question this view answers, ending with '?'",
    )
    .describe(
      "The one question this view answers for the reader, such as 'Who owns each piece of content?'; shown on its tab",
    ),
};

const areaSchema = z.object({
  id: identifier.describe("Unique across the whole plan"),
  label: labelSchema,
});

const conceptNodeSchema = z.object({
  ...itemShape,
  area: identifier.optional().describe("Id of the area this node sits in"),
});

const linkSchema = z.object({
  ...itemShape,
  label: labelSchema.describe("What the link means, such as 'owns'; drawn on the arrow"),
  from: identifier.describe("Id of the node it starts at"),
  to: identifier.describe("Id of the node it points to"),
});

const conceptSchema = z
  .object({
    ...viewShape,
    form: z.literal("concept"),
    direction: z
      .enum(["down", "right"])
      .default("down")
      .describe("Which way the links run"),
    areas: z
      .array(areaSchema)
      .default([])
      .describe("Boxes around nodes that belong together, such as one per owner or system"),
    nodes: z.array(conceptNodeSchema).min(1),
    links: z.array(linkSchema).default([]),
  })
  .describe(
    "Things and how they relate, as a small graph: who owns what, what the problem is, what depends on what",
  );

const actionSchema = labelSchema.describe(
  "The button or gesture, such as 'Next'; drawn inside the card",
);

const failureSchema = z.object({
  ...itemShape,
  action: actionSchema.optional(),
  returnsTo: identifier
    .optional()
    .describe("Id of the screen the action leads back to"),
});

const screenSchema = z.object({
  ...foldableShape,
  action: actionSchema.optional(),
  returnsTo: identifier
    .optional()
    .describe("Id of an earlier screen the action leads back to, such as 'Talk again'"),
  failures: z
    .array(failureSchema)
    .default([])
    .describe("What can go wrong on this screen; drawn under it"),
});

const journeySchema = z
  .object({
    ...viewShape,
    form: z.literal("journey"),
    screens: z
      .array(screenSchema)
      .min(1)
      .describe("The happy path, in the order the person meets the screens"),
  })
  .describe("The screens a person goes through, as a journey");

const stepShape = {
  ...foldableShape,
  failure: z
    .object({
      code: z.string().min(1).max(12).describe("Such as '429'"),
      label: labelSchema,
    })
    .optional()
    .describe("The error this step answers with; drawn under it"),
};

const flowSchema = z.object({
  ...itemShape,
  steps: z.array(z.object(stepShape)).min(1).describe("In the order they run"),
});

const stepSchema = z.object({
  ...stepShape,
  reuses: identifier
    .optional()
    .describe("Id of a flow in flows this step runs; drawn under it"),
});

const endpointSchema = z.object({
  ...foldableShape,
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z
    .string()
    .min(1)
    .max(60, "keep paths to 60 characters"),
  steps: z
    .array(stepSchema)
    .min(1)
    .describe("In the order they run; mcdraw numbers them"),
});

const pipelineSchema = z
  .object({
    ...viewShape,
    form: z.literal("pipeline"),
    endpoints: z
      .array(endpointSchema)
      .min(1)
      .describe("Drawn as lanes, top to bottom in this order"),
    flows: z
      .array(flowSchema)
      .default([])
      .describe("Sequences that several steps run"),
  })
  .describe("What each endpoint does, as a pipeline of steps");

const pieceSchema = z.object({
  ...foldableShape,
  kind: z
    .enum(["route", "component", "hook", "client", "config"])
    .describe("Drawn above the label"),
  parent: identifier
    .optional()
    .describe("Id of the piece that uses this one; leave it out on the route"),
});

const treeSchema = z
  .object({
    ...viewShape,
    form: z.literal("tree"),
    pieces: z
      .array(pieceSchema)
      .min(1)
      .describe("Children of one parent are drawn top to bottom in this order"),
  })
  .describe("Which pieces a page has and who uses whom, as a tree from the route down");

const participantSchema = z.object(itemShape);

const messageSchema = z.object({
  ...itemShape,
  from: identifier.describe("Id of the participant that sends it"),
  to: identifier.describe("Id of the participant that receives it"),
  payload: z
    .string()
    .min(1)
    .max(labelLimit, "keep payloads to 40 characters; move the rest into description")
    .optional()
    .describe("What travels, such as '{ uuid }'; drawn under the arrow"),
});

const sequenceSchema = z
  .object({
    ...viewShape,
    form: z.literal("sequence"),
    participants: z
      .array(participantSchema)
      .min(2)
      .max(6, "draw at most 6 participants; split the exchange into two views")
      .describe("Drawn as columns, left to right in this order"),
    messages: z
      .array(messageSchema)
      .min(1)
      .describe("In the order they happen; mcdraw numbers them"),
  })
  .describe("Who sends what to whom, as a sequence diagram");

const fieldSchema = z.object({
  ...foldableShape,
  type: z
    .string()
    .min(1)
    .max(24, "keep types to 24 characters")
    .optional()
    .describe("Such as 'varchar(255)'; drawn after the name"),
});

const tableSchema = z.object({
  ...foldableShape,
  fields: z
    .array(fieldSchema)
    .default([])
    .describe("Drawn inside the table, top to bottom in this order"),
});

const relationSchema = z.object({
  ...itemShape,
  from: identifier.describe("Id of the table that holds the reference"),
  to: identifier.describe("Id of the table it points to"),
});

const entitiesSchema = z
  .object({
    ...viewShape,
    form: z.literal("entities"),
    tables: z
      .array(tableSchema)
      .min(1)
      .describe("Drawn left to right in this order"),
    relations: z
      .array(relationSchema)
      .default([])
      .describe("Drawn as arrows below the tables, with the label on the arrow"),
  })
  .describe("Tables, their fields and how they relate, as an entity-relationship diagram");

const viewSchema = z.discriminatedUnion("form", [
  conceptSchema,
  journeySchema,
  pipelineSchema,
  treeSchema,
  sequenceSchema,
  entitiesSchema,
]);

const decisionSchema = z.object({
  id: identifier.describe("Unique across the whole plan"),
  text: z.string().min(1).describe("The decision the user has to make"),
  blocks: z
    .array(identifier)
    .min(1)
    .describe("Ids of the items this decision blocks; each gets a numbered marker"),
});

const tabLabel = z.string().trim().min(1).max(questionLimit);
const tabsSchema = z
  .array(
    z.object({
      id: identifier.refine((id) => id !== overviewId, "overview is reserved"),
      label: tabLabel.describe("Topic name in the user's language"),
      views: z
        .array(
          z.object({
            id: identifier.describe("Reference to an existing view id"),
            label: tabLabel
              .optional()
              .describe("Short subtab name, defaults to the question"),
          }),
        )
        .min(1),
    }),
  )
  .min(1)
  .optional()
  .describe(
    "Optional ordered topics. Include every view id exactly once. Give sibling drawings distinct short labels.",
  );

export const planSchema = z.object({
  name: diagramNameSchema,
  title: z.string().min(1),
  summary: z
    .string()
    .min(1)
    .optional()
    .describe("One or two sentences shown on the overview"),
  tabs: tabsSchema,
  views: z
    .array(viewSchema)
    .min(1, "draw at least one view")
    .describe(
      "In reading order; each view answers one question the reader has about this plan, in the form that answers it best",
    ),
  decisions: z
    .array(decisionSchema)
    .default([])
    .describe("Every open decision; never draw a decision as an item"),
});

export const planChangesSchema = z.object({
  name: diagramNameSchema,
  title: z.string().min(1).optional(),
  summary: z.string().min(1).optional(),
  tabs: tabsSchema,
  views: z
    .array(viewSchema)
    .default([])
    .describe(
      "Each view replaces the saved view with its id; a new id is added at the end",
    ),
  removeViews: z
    .array(identifier)
    .default([])
    .describe("Ids of the saved views to remove"),
  decisions: z
    .array(decisionSchema)
    .optional()
    .describe("Replaces every decision when given"),
});

export type Plan = z.infer<typeof planSchema>;
export type PlanChanges = z.infer<typeof planChangesSchema>;
export type PlanView = Plan["views"][number];
export type ViewForm = PlanView["form"];
export type Item = z.infer<typeof participantSchema>;
export type ItemStatus = Item["status"];
export type ConceptView = z.infer<typeof conceptSchema>;
export type ConceptNode = z.infer<typeof conceptNodeSchema>;
export type JourneyView = z.infer<typeof journeySchema>;
export type Screen = z.infer<typeof screenSchema>;
export type PipelineView = z.infer<typeof pipelineSchema>;
export type Endpoint = z.infer<typeof endpointSchema>;
export type Step = z.infer<typeof stepSchema>;
export type Flow = z.infer<typeof flowSchema>;
export type TreeView = z.infer<typeof treeSchema>;
export type Piece = z.infer<typeof pieceSchema>;
export type SequenceView = z.infer<typeof sequenceSchema>;
export type Message = z.infer<typeof messageSchema>;
export type EntitiesView = z.infer<typeof entitiesSchema>;
export type Field = z.infer<typeof fieldSchema>;
export type Table = z.infer<typeof tableSchema>;
export type Relation = z.infer<typeof relationSchema>;

export type PlanRecord = {
  project: string;
  root: string;
  updatedAt: string;
  origin?: Origin;
  plan: Plan;
};

export class PlanError extends Error {}

function findDuplicates(ids: string[]) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return [...duplicates];
}

// Keep one canonical order for rendering, search, focus and old flat readers.
function orderByTabs(plan: Plan) {
  if (!plan.tabs) return;
  const byId = new Map(plan.views.map((view) => [view.id, view]));
  const order = plan.tabs.flatMap((tab) => tab.views.map((view) => view.id));
  const assigned = new Set(order);
  const errors = [
    ...findDuplicates(plan.tabs.map((t) => t.id)).map(
      (id) => `duplicate tab id '${id}'`,
    ),
    ...findDuplicates(order).map((id) => `assign view '${id}' to only one tab`),
    ...order
      .filter((id) => !byId.has(id))
      .map((id) => `unknown tab view '${id}'`),
    ...plan.views
      .filter((view) => !assigned.has(view.id))
      .map((view) => `view '${view.id}' needs a tab`),
  ];
  if (errors.length) throw new PlanError(errors.join("\n"));
  plan.views = order.map((id) => byId.get(id)!);
}

const unknownEnds = (
  kind: string,
  item: { id: string; from: string; to: string },
  known: Set<string>,
  target: string,
) =>
  [item.from, item.to]
    .filter((end) => !known.has(end))
    .map((end) => `${kind} '${item.id}' points to unknown ${target} '${end}'`);

const checkPieces = (pieces: Piece[]) => {
  const parentOf = new Map(pieces.map((piece) => [piece.id, piece.parent]));
  return pieces.flatMap((piece) => {
    if (piece.parent && !parentOf.has(piece.parent)) {
      return [`piece '${piece.id}' has unknown parent '${piece.parent}'`];
    }
    const visited = new Set<string>();
    let ancestor = piece.parent;
    while (ancestor && ancestor !== piece.id && !visited.has(ancestor)) {
      visited.add(ancestor);
      ancestor = parentOf.get(ancestor);
    }
    return ancestor === piece.id
      ? [`piece '${piece.id}' is its own ancestor`]
      : [];
  });
};

const checkReferences = (view: PlanView): string[] => {
  switch (view.form) {
    case "concept": {
      const areaIds = new Set(view.areas.map((area) => area.id));
      const nodeIds = new Set(view.nodes.map((node) => node.id));
      return [
        ...view.nodes.flatMap((node) =>
          node.area && !areaIds.has(node.area)
            ? [`node '${node.id}' sits in unknown area '${node.area}'`]
            : [],
        ),
        ...view.links.flatMap((link) =>
          unknownEnds("link", link, nodeIds, "node"),
        ),
      ];
    }
    case "journey": {
      const screenIds = new Set(view.screens.map((screen) => screen.id));
      return view.screens
        .flatMap((screen) => [
          { kind: "screen", item: screen },
          ...screen.failures.map((failure) => ({
            kind: "failure",
            item: failure,
          })),
        ])
        .flatMap(({ kind, item }) =>
          item.returnsTo && !screenIds.has(item.returnsTo)
            ? [
                `${kind} '${item.id}' returns to unknown screen '${item.returnsTo}'`,
              ]
            : [],
        );
    }
    case "pipeline": {
      const flowIds = new Set(view.flows.map((flow) => flow.id));
      return view.endpoints
        .flatMap((endpoint) => endpoint.steps)
        .flatMap((step) =>
          step.reuses && !flowIds.has(step.reuses)
            ? [`step '${step.id}' reuses unknown flow '${step.reuses}'`]
            : [],
        );
    }
    case "tree":
      return checkPieces(view.pieces);
    case "sequence": {
      const participantIds = new Set(view.participants.map((item) => item.id));
      return view.messages.flatMap((message) =>
        unknownEnds("message", message, participantIds, "participant"),
      );
    }
    case "entities": {
      const tableIds = new Set(view.tables.map((table) => table.id));
      return view.relations.flatMap((relation) =>
        unknownEnds("relation", relation, tableIds, "table"),
      );
    }
  }
};

export const parsePlan = (input: unknown): Plan => {
  const parsed = planSchema.safeParse(input);
  if (!parsed.success) {
    throw new PlanError(z.prettifyError(parsed.error));
  }
  const plan = parsed.data;
  const itemIds = listItems(plan).map(({ item }) => item.id);
  const ids = [
    ...itemIds,
    ...plan.views.flatMap((view) =>
      view.form === "concept" ? view.areas.map((area) => area.id) : [],
    ),
    ...plan.decisions.map((decision) => decision.id),
  ];
  const known = new Set(itemIds);
  const problems = [
    ...findDuplicates(plan.views.map((view) => view.id)).map(
      (id) => `view id '${id}' is used more than once`,
    ),
    ...findDuplicates(ids).map((id) => `id '${id}' is used more than once`),
    ...plan.views.flatMap(checkReferences),
    ...plan.decisions.flatMap((decision) =>
      decision.blocks
        .filter((id) => !known.has(id))
        .map((id) => `decision '${decision.id}' blocks unknown item '${id}'`),
    ),
  ];
  if (problems.length === 0) {
    orderByTabs(plan);
    problems.push(...checkVisibleLimit(plan));
  }
  if (problems.length > 0) {
    throw new PlanError(problems.join("\n"));
  }
  return plan;
};

export const applyPlanChanges = (plan: Plan, changes: PlanChanges): Plan => {
  const missing = changes.removeViews.filter(
    (id) => !plan.views.some((view) => view.id === id),
  );
  if (missing.length > 0) {
    throw new PlanError(
      missing.map((id) => `there is no view '${id}' to remove`).join("\n"),
    );
  }
  const views = plan.views.filter(
    (view) => !changes.removeViews.includes(view.id),
  );
  for (const view of changes.views) {
    const index = views.findIndex((saved) => saved.id === view.id);
    if (index === -1) {
      views.push(view);
    } else {
      views[index] = view;
    }
  }
  return parsePlan({
    ...plan,
    title: changes.title ?? plan.title,
    summary: changes.summary ?? plan.summary,
    views,
    ...(changes.tabs && { tabs: changes.tabs }),
    decisions: changes.decisions ?? plan.decisions,
  });
};
