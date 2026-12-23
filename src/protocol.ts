import type { ConceptLayouts } from "./plan/geometry.ts";
import type { Plan } from "./plan/schema.ts";

export type Origin = { agent: "claude"; session?: string } | { agent: "codex" };

type SceneHeader = {
  key: string;
  project: string;
  name: string;
  title: string;
  root: string;
  updatedAt: string;
  origin?: Origin;
};

export type PublishedPlanScene = SceneHeader & { kind: "plan"; plan: Plan };

export type PlanScene = PublishedPlanScene & { layouts: ConceptLayouts };

export type PublishedScene = PublishedPlanScene;

export type Focus = { sceneKey: string; view?: string; nodeId?: string };
