import { z } from "zod";
import { parsePlan } from "../plan/schema.ts";
import type { ConceptLayouts } from "../plan/geometry.ts";

const coordinate = z.number().finite().min(-100000).max(100000);
const point = z.object({ x: coordinate, y: coordinate });
const box = point.extend({
  width: coordinate.positive(),
  height: coordinate.positive(),
});
const path = z.array(point).min(2).max(1000);
const layoutMap = z.record(
  z.string(),
  z.object({
    nodes: z.record(z.string(), box),
    areas: z.record(z.string(), box),
    links: z.record(z.string(), path),
  }),
);

export class DrawingTooLarge extends Error {
  constructor() {
    super(
      "This diagram exceeds the 750,000-byte hosting limit including geometry. Offer to shorten descriptions or split the diagram with the user's approval.",
    );
  }
}

// Only the structured drawing and its geometry cross the local/cloud boundary.
// A Scene also contains the absolute project path, session and local identifiers.
export function snapshot(input: { plan: unknown; layouts: unknown }) {
  const plan = parsePlan(input.plan);
  plan.name = "diagram";
  const layouts: ConceptLayouts = {};
  const parsed = layoutMap.parse(input.layouts);
  for (const view of plan.views) {
    if (view.form !== "concept") continue;
    const graph = parsed[view.id];
    if (!graph) throw new Error("Missing concept layout");
    layouts[view.id] = {
      nodes: Object.fromEntries(
        view.nodes.map(({ id }) => [id, box.parse(graph.nodes[id])]),
      ),
      areas: Object.fromEntries(
        view.areas.map(({ id }) => [id, box.parse(graph.areas[id])]),
      ),
      links: Object.fromEntries(
        view.links.map(({ id }) => [id, path.parse(graph.links[id])]),
      ),
    };
  }
  // Layout keys are arbitrary diagram IDs, including the word "evidence".
  const cleanPlan = JSON.parse(
    JSON.stringify(plan, (key, value) =>
      key === "evidence" ? undefined : value,
    ),
  );
  const content = JSON.stringify({ plan: cleanPlan, layouts });
  if (new TextEncoder().encode(content).length > 750000) {
    throw new DrawingTooLarge();
  }
  return content;
}

export function readSnapshot(content: string) {
  const clean = JSON.parse(snapshot(JSON.parse(content)));
  return {
    plan: parsePlan(clean.plan),
    layouts: layoutMap.parse(clean.layouts),
  };
}
export type Drawing = ReturnType<typeof readSnapshot>;
