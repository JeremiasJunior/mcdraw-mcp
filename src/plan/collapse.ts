import type {
  EntitiesView,
  Endpoint,
  Item,
  JourneyView,
  Piece,
  PipelineView,
  Plan,
  Step,
  Table,
  TreeView,
} from "./schema.ts";

export type Entry<T> =
  | { kind: "item"; item: T }
  | { kind: "group"; id: string; items: T[]; isExpanded: boolean };

export const noGroups: ReadonlySet<string> = new Set();

const collapseRuns = <T extends Item>(
  items: T[],
  isShown: (item: T) => boolean,
  prefix: string,
  expanded: ReadonlySet<string>,
): Entry<T>[] => {
  const entries: Entry<T>[] = [];
  for (const item of items) {
    const last = entries.at(-1);
    if (isShown(item)) {
      entries.push({ kind: "item", item });
    } else if (last?.kind === "group") {
      last.items.push(item);
    } else {
      const id = `${prefix}:${item.id}`;
      entries.push({ kind: "group", id, items: [item], isExpanded: expanded.has(id) });
    }
  }
  return entries.flatMap((entry) =>
    entry.kind === "group" && entry.items.length === 1
      ? entry.items.map((item) => ({ kind: "item" as const, item }))
      : [entry],
  );
};

export const entryIds = <T extends Item>(
  entries: Entry<T>[],
  idsOf: (item: T) => string[],
) => entries.flatMap((entry) => (entry.kind === "group" ? [entry.id] : idsOf(entry.item)));

const foldRules = (plan: Plan) => {
  const blocked = new Set(plan.decisions.flatMap((decision) => decision.blocks));
  const isBlocked = (item: Item) => blocked.has(item.id);
  return {
    isBlocked,
    isShown: (item: Item & { folded: boolean }) => !item.folded || isBlocked(item),
  };
};

export const collapseJourney = (
  plan: Plan,
  journey: JourneyView,
  expanded: ReadonlySet<string>,
) => {
  const { isBlocked, isShown } = foldRules(plan);
  const shown = new Set(
    journey.screens
      .filter((screen) => isShown(screen) || screen.failures.some(isBlocked))
      .map((screen) => screen.id),
  );
  let size = 0;
  while (size !== shown.size) {
    size = shown.size;
    for (const screen of journey.screens.filter((candidate) => shown.has(candidate.id))) {
      for (const item of [screen, ...screen.failures]) {
        if (item.returnsTo) {
          shown.add(item.returnsTo);
        }
      }
    }
  }
  return collapseRuns(
    journey.screens,
    (screen) => shown.has(screen.id),
    "screens",
    expanded,
  );
};

export const collapsePipeline = (
  plan: Plan,
  pipeline: PipelineView,
  expanded: ReadonlySet<string>,
) => {
  const { isBlocked, isShown } = foldRules(plan);
  const flowOf = (step: Step) => {
    const flow = pipeline.flows.find((candidate) => candidate.id === step.reuses);
    return (
      flow && {
        flow,
        steps: collapseRuns(flow.steps, isShown, `flow:${step.id}`, expanded),
        isBlocked: [flow, ...flow.steps].some(isBlocked),
      }
    );
  };
  const holdsBlocked = (step: Step) =>
    isBlocked(step) || flowOf(step)?.isBlocked === true;
  return {
    endpoints: collapseRuns(
      pipeline.endpoints,
      (endpoint) => isShown(endpoint) || endpoint.steps.some(holdsBlocked),
      "endpoints",
      expanded,
    ),
    stepsOf: (endpoint: Endpoint) =>
      collapseRuns(
        endpoint.steps,
        (step) => isShown(step) || holdsBlocked(step),
        "steps",
        expanded,
      ),
    flowOf,
  };
};

export const collapseTree = (
  plan: Plan,
  tree: TreeView,
  expanded: ReadonlySet<string>,
) => {
  const { isBlocked, isShown } = foldRules(plan);
  const piecesUnder = (parent: string | undefined) =>
    tree.pieces.filter((piece) => piece.parent === parent);
  const holdsBlocked = (piece: Piece): boolean =>
    isBlocked(piece) || piecesUnder(piece.id).some(holdsBlocked);
  const isPieceShown = (piece: Piece) => isShown(piece) || holdsBlocked(piece);
  return {
    roots: collapseRuns(piecesUnder(undefined), isPieceShown, "pieces", expanded),
    childrenOf: (piece: Piece) =>
      collapseRuns(piecesUnder(piece.id), isPieceShown, "pieces", expanded),
  };
};

export const collapseEntities = (
  plan: Plan,
  entities: EntitiesView,
  expanded: ReadonlySet<string>,
) => {
  const { isBlocked, isShown } = foldRules(plan);
  const blockedEnds = new Set(
    entities.relations
      .filter(isBlocked)
      .flatMap((relation) => [relation.from, relation.to]),
  );
  const tables = collapseRuns(
    entities.tables,
    (table) =>
      isShown(table) || table.fields.some(isBlocked) || blockedEnds.has(table.id),
    "tables",
    expanded,
  );
  const drawn = new Set(
    tables.flatMap((entry) =>
      entry.kind === "item"
        ? [entry.item.id]
        : entry.isExpanded
          ? entry.items.map((table) => table.id)
          : [],
    ),
  );
  return {
    tables,
    fieldsOf: (table: Table) => collapseRuns(table.fields, isShown, "fields", expanded),
    relations: entities.relations.filter(
      (relation) => drawn.has(relation.from) && drawn.has(relation.to),
    ),
  };
};
