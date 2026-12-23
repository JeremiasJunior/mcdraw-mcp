import type { Plan, ViewForm } from "./schema.ts";

export const overviewId = "overview";

export const itemNouns: Record<ViewForm, string> = {
  concept: "nodes and links",
  journey: "screens and failures",
  pipeline: "steps",
  tree: "pieces",
  sequence: "messages",
  entities: "tables, fields and relations",
};

export type Topic = NonNullable<Plan["tabs"]>[number];

export const formNames: Record<ViewForm, string> = {
  concept: "Map",
  journey: "Journey",
  pipeline: "Pipeline",
  tree: "Structure",
  sequence: "Sequence",
  entities: "Data",
};

// Existing diagrams keep their original tab strip and single-row overview.
export function topicsFor(plan: Plan): Topic[] | undefined {
  if (plan.tabs) return plan.tabs;
  if (plan.views.length <= 4) return;
  return defaultTopics(plan);
}

export function defaultTopics(plan: Plan): Topic[] {
  const seen = new Map<ViewForm, number>();
  const repeated = new Set<ViewForm>();
  for (const { form } of plan.views) {
    if (seen.has(form)) repeated.add(form);
    seen.set(form, 0);
  }
  return plan.views.map(({ id, form }) => {
    const index = seen.get(form)! + 1;
    seen.set(form, index);
    const label = formNames[form] + (repeated.has(form) ? " " + index : "");
    return { id, label, views: [{ id }] };
  });
}
