import { layoutDiagram } from "../diagram/layout.ts";
import type { PlanScene, PublishedPlanScene } from "../protocol.ts";
import {
  type ConceptGraph,
  type ConceptLayouts,
  conceptNodeSize,
} from "./geometry.ts";
import type { ConceptView, Plan, PlanRecord } from "./schema.ts";

const placeConcept = async (view: ConceptView): Promise<ConceptGraph> => {
  const layout = await layoutDiagram(
    {
      direction: view.direction,
      nodes: view.nodes.map((node) => ({ id: node.id, group: node.area })),
      groups: view.areas,
      edges: view.links,
    },
    new Map(view.nodes.map((node) => [node.id, conceptNodeSize(node)])),
  );
  return {
    nodes: Object.fromEntries(layout.nodes),
    areas: Object.fromEntries(layout.groups),
    links: Object.fromEntries(layout.edges),
  };
};

const placeConcepts = async (plan: Plan): Promise<ConceptLayouts> =>
  Object.fromEntries(
    await Promise.all(
      plan.views.flatMap((view) =>
        view.form === "concept"
          ? [placeConcept(view).then((graph) => [view.id, graph] as const)]
          : [],
      ),
    ),
  );

export const planScene = (record: PlanRecord): PublishedPlanScene => ({
  key: `${record.project}/${record.plan.name}`,
  project: record.project,
  name: record.plan.name,
  title: record.plan.title,
  root: record.root,
  updatedAt: record.updatedAt,
  ...(record.origin ? { origin: record.origin } : {}),
  kind: "plan",
  plan: record.plan,
});

export const placePlan = async (
  scene: PublishedPlanScene,
): Promise<PlanScene> => ({
  ...scene,
  layouts: await placeConcepts(scene.plan),
});
