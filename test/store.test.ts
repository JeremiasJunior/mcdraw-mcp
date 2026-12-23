import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { parseDiagram } from "../src/diagram/schema.ts";
import { parsePlan } from "../src/plan/schema.ts";
import { createStore, projectIdFor } from "../src/store.ts";
import { referencePlan } from "./planFixture.ts";

const recordFor = (project: string, name: string) => ({
  project,
  root: `/work/${project}`,
  updatedAt: "2026-12-13T00:00:00.000Z",
  diagram: parseDiagram({ name, title: name, nodes: [{ id: "a", label: "A" }] }),
});

describe("store", async () => {
  const home = await mkdtemp(join(tmpdir(), "mcdraw-store-"));
  after(() => rm(home, { recursive: true, force: true }));
  const store = createStore(home);

  it("saves a record under diagrams/<project>/<name>.json and loads it back", async () => {
    const record = recordFor("shop", "brand-cms");
    await store.diagrams.save(record);
    assert.deepEqual(await store.diagrams.load("shop", "brand-cms"), record);
    const file = JSON.parse(
      await readFile(join(home, "diagrams", "shop", "brand-cms.json"), "utf8"),
    );
    assert.equal(file.diagram.title, "brand-cms");
  });

  it("returns undefined for a diagram that was never saved", async () => {
    assert.equal(await store.diagrams.load("shop", "missing"), undefined);
    assert.equal(await store.diagrams.load("nobody", "missing"), undefined);
  });

  it("lists one project or every project, sorted by name", async () => {
    await store.diagrams.save(recordFor("shop", "agenda"));
    await store.diagrams.save(recordFor("blog", "posts"));
    const shop = await store.diagrams.list("shop");
    assert.deepEqual(
      shop.records.map((record) => record.diagram.name),
      ["agenda", "brand-cms"],
    );
    const all = await store.diagrams.list();
    assert.deepEqual(
      all.records.map((record) => `${record.project}/${record.diagram.name}`),
      ["blog/posts", "shop/agenda", "shop/brand-cms"],
    );
    assert.deepEqual(all.problems, []);
  });

  it("reports a damaged file and still lists the others", async () => {
    await writeFile(join(home, "diagrams", "shop", "broken.json"), "{ nope");
    await writeFile(
      join(home, "diagrams", "shop", "invalid.json"),
      JSON.stringify({ ...recordFor("shop", "invalid"), diagram: { name: "x" } }),
    );
    await writeFile(join(home, "diagrams", "stray.json"), "{}");
    await mkdir(join(home, "diagrams", "shop", "folder.json"));
    const { records, problems } = await store.diagrams.list("shop");
    assert.deepEqual(
      records.map((record) => record.diagram.name),
      ["agenda", "brand-cms"],
    );
    assert.equal(problems.length, 2);
    assert.match(problems[0] ?? "", /broken\.json: /);
    assert.match(problems[1] ?? "", /invalid\.json: /);
  });

  it("lists nothing when the home folder does not exist yet", async () => {
    const empty = createStore(join(home, "absent"));
    assert.deepEqual(await empty.diagrams.list(), { records: [], problems: [] });
    assert.deepEqual(await empty.diagrams.list("shop"), { records: [], problems: [] });
  });

  it("saves and loads the agent session that drew a diagram", async () => {
    const record = {
      ...recordFor("shop", "with-origin"),
      origin: { agent: "claude" as const, session: "8f0c2b1e-5d7a" },
    };
    await store.diagrams.save(record);
    assert.deepEqual(await store.diagrams.load("shop", "with-origin"), record);
  });
});

describe("store: plans", async () => {
  const home = await mkdtemp(join(tmpdir(), "mcdraw-plans-"));
  after(() => rm(home, { recursive: true, force: true }));
  const store = createStore(home);
  const record = {
    project: "shop",
    root: "/work/shop",
    updatedAt: "2026-12-14T00:00:00.000Z",
    plan: parsePlan(referencePlan),
  };

  it("saves a plan under plans/<project>/<name>.json, apart from the diagrams", async () => {
    await store.plans.save(record);
    assert.deepEqual(await store.plans.load("shop", "public-session"), record);
    const file = JSON.parse(
      await readFile(join(home, "plans", "shop", "public-session.json"), "utf8"),
    );
    assert.equal(file.plan.title, "Public session booking");
    assert.equal(await store.diagrams.load("shop", "public-session"), undefined);
    assert.deepEqual(await store.diagrams.list(), { records: [], problems: [] });
  });

  it("reports a plan saved with the layer views, which have no questions", async () => {
    await writeFile(
      join(home, "plans", "shop", "stale.json"),
      JSON.stringify({
        ...record,
        plan: {
          name: "stale",
          title: "Stale",
          views: { dataFlow: { participants: [], messages: [] } },
          questions: [],
        },
      }),
    );
    const { records, problems } = await store.plans.list("shop");
    assert.deepEqual(
      records.map((entry) => entry.plan.name),
      ["public-session"],
    );
    assert.equal(problems.length, 1);
    assert.match(problems[0] ?? "", /stale\.json: .*expected array, received object\n.*at views$/);
  });
});

describe("projectIdFor", () => {
  it("turns the folder name into a slug", () => {
    assert.equal(projectIdFor("/work/My Shop_v2"), "my-shop-v2");
    assert.equal(projectIdFor("/work/example/root"), "root");
    assert.equal(projectIdFor("/"), "project");
    assert.equal(projectIdFor("/work/日本"), "project");
  });
});
