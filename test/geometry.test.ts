import assert from "node:assert/strict";
import { test } from "node:test";
import { conceptNodeSize } from "../src/plan/geometry.ts";
import { conceptView, referencePlan } from "./planFixture.ts";
import { placePlan, planScene } from "../src/plan/scene.ts";
import { parsePlan } from "../src/plan/schema.ts";
import { snapshot } from "../src/cloud/snapshot.ts";

test("concept positions survive publishing without local file evidence", async () => {
  const plan = parsePlan({ ...referencePlan, views: [conceptView], decisions: [] });
  const view = plan.views[0]!;
  assert.ok(view.form === "concept");
  const node = view.nodes[0]!;
  assert.deepEqual(conceptNodeSize({ ...node, label: "A" }), { width: 160, height: 50.5 });
  assert.equal(conceptNodeSize({ ...node, label: "図".repeat(10) }).width, 208);
  const scene = await placePlan(planScene({
    root: "/example/private",
    project: "example",
    plan,
    updatedAt: "2026-01-01T00:00:00Z",
  }));
  const drawing = snapshot(scene);
  assert.doesNotMatch(drawing, /"evidence":|\/example\/private/);
  assert.deepEqual(JSON.parse(drawing).layouts, scene.layouts);
});
