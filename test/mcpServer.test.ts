import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseDiagram } from "../src/diagram/schema.ts";
import { createMcpServer } from "../src/mcpServer.ts";
import type { Focus, PublishedScene } from "../src/protocol.ts";
import { createStore } from "../src/store.ts";
import { conceptView, referencePlan, sequenceView, topicPlan } from "./planFixture.ts";

const plan = referencePlan;

const bareMessages = {
  ...referencePlan,
  views: [
    {
      ...sequenceView,
      messages: sequenceView.messages.map(({ evidence: _evidence, ...message }) => message),
    },
    ...referencePlan.views.slice(1),
  ],
};

const textOf = (result: Awaited<ReturnType<Client["callTool"]>>) => {
  const [first] = result.content as { type: string; text: string }[];
  return first?.text ?? "";
};

describe("mcp server", async () => {
  const home = await mkdtemp(join(tmpdir(), "mcdraw-mcp-"));
  after(() => rm(home, { recursive: true, force: true }));
  const store = createStore(home);
  let published: PublishedScene[] = [];
  let publishError: Error | undefined;
  let focus: Focus | undefined;
  let focusError: Error | undefined;

  const connect = async ({
    clientName = "test",
    ...options
  }: Partial<Parameters<typeof createMcpServer>[0]> & { clientName?: string }) => {
    const server = createMcpServer({
      root: "/work/shop",
      project: "shop",
      store,
      publish: async (scene) => {
        if (publishError) {
          throw publishError;
        }
        published.push(scene);
        return `http://localhost:4870/?scene=${scene.key}`;
      },
      readFocus: async () => {
        if (focusError) {
          throw focusError;
        }
        return focus;
      },
      version: "1.0.0",
      ...options,
    });
    const connected = new Client({ name: clientName, version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await connected.connect(clientTransport);
    after(() => connected.close());
    return connected;
  };
  const client = await connect({});

  beforeEach(() => {
    published = [];
    publishError = undefined;
    focus = undefined;
    focusError = undefined;
  });

  it("offers the five plan tools and tells the agent to start from the reader's questions", async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      ["draw_plan", "get_focus", "get_plan", "list_plans", "update_plan"],
    );
    const instructionsText = client.getInstructions() ?? "";
    assert.match(instructionsText, /Start from the questions, not from the layers/);
    assert.match(instructionsText, /existing \(in the code/);
    assert.match(instructionsText, /split its question in two or fold/);
    assert.match(instructionsText, /Call get_focus/);
  });

  it("saves a drawn plan, shows its overview and names items without evidence", async () => {
    const result = await client.callTool({ name: "draw_plan", arguments: bareMessages });
    assert.equal(result.isError, undefined);
    assert.equal(
      textOf(result),
      [
        "Drew 'public-session' at http://localhost:4870/?scene=shop/public-session",
        "These existing or changed items cite no evidence; add a file:line or URL, or mark them proposed: reserve, lock",
      ].join("\n"),
    );
    assert.equal(published.length, 1);
    const [scene] = published;
    assert.equal(scene?.key, "shop/public-session");
    assert.ok(scene?.kind === "plan");
    assert.equal("layouts" in scene, false, "the canvas server lays out the plan, not the agent");
    assert.deepEqual(
      scene.plan.views.map((view) => view.id),
      ["exchange", "journey", "server", "page"],
    );
    const saved = await store.plans.load("shop", "public-session");
    assert.equal(saved?.root, "/work/shop");
    assert.equal(saved?.origin, undefined);
  });

  it("keeps plans from another folder with the same name out of sync", async () => {
    const sibling = await connect({ root: "/another/shop" });
    const count = published.length;
    for (const [name, args] of [
      ["draw_plan", bareMessages],
      ["get_plan", { name: bareMessages.name }],
      ["update_plan", { name: bareMessages.name, title: "Unrelated work" }],
    ] as const) {
      const result = await sibling.callTool({ name, arguments: args });
      assert.equal(result.isError, true);
    }
    assert.equal(published.length, count);
    assert.equal((await store.plans.load("shop", bareMessages.name))?.root, "/work/shop");
  });

  it("refuses a view that shows too much and tells the agent to split its question", async () => {
    const messages = Array.from({ length: 13 }, (_, index) => ({
      id: `message-${index}`,
      label: `Message ${index}`,
      from: "browser",
      to: "api",
      status: "proposed",
    }));
    const result = await client.callTool({
      name: "draw_plan",
      arguments: {
        ...plan,
        name: "crowded",
        views: [{ ...sequenceView, messages }],
        decisions: [],
      },
    });
    assert.equal(result.isError, true);
    assert.match(
      textOf(result),
      /view 'exchange' \(Who sends what when a visitor books\?\) shows 13 items at once and the limit is 12: split it into two views with narrower questions\./,
    );
    assert.deepEqual(published, []);
    assert.equal(await store.plans.load("shop", "crowded"), undefined);
  });

  it("preserves topic names, order, focus and a single scene across MCP updates", async () => {
    const name = plan.name;
    const result = await client.callTool({ name: "draw_plan", arguments: { ...topicPlan, name } });
    assert.equal(result.isError, undefined);
    const tabs = topicPlan.tabs.toReversed();
    const changed = await client.callTool({ name: "update_plan", arguments: { name, tabs } });
    assert.equal(changed.isError, undefined);
    assert.deepEqual(
      published.map((scene) => scene.key),
      ["shop/public-session", "shop/public-session"],
    );
    const saved = JSON.parse(
      textOf(await client.callTool({ name: "get_plan", arguments: { name } })),
    );
    assert.deepEqual(saved.tabs, tabs);
    assert.equal(saved.views[1].id, "cancel");
    focus = { sceneKey: "shop/public-session", view: "cancel", nodeId: "request-cancel" };
    const answer = JSON.parse(textOf(await client.callTool({ name: "get_focus", arguments: {} })));
    assert.equal(answer.view.tab.label, "Sequências");
    assert.equal(answer.selected.view.label, "Cancelamento");
    assert.deepEqual(answer.selected.view, answer.view);
  });

  it("refuses a label that reads like a question", async () => {
    const result = await client.callTool({
      name: "draw_plan",
      arguments: {
        ...plan,
        name: "asking",
        views: [
          {
            ...sequenceView,
            messages: [{ id: "m", label: "Which key?", from: "browser", to: "api" }],
          },
        ],
        decisions: [],
      },
    });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /this reads like a question; put it in decisions/);
    assert.deepEqual(published, []);
  });

  it("rejects a plan name that is not a file-safe slug", async () => {
    const result = await client.callTool({
      name: "draw_plan",
      arguments: { ...plan, name: "../escape" },
    });
    assert.equal(result.isError, true);
    assert.deepEqual(published, []);
  });

  it("refuses the name of an older diagram", async () => {
    await store.diagrams.save({
      project: "shop",
      root: "/work/shop",
      updatedAt: "2026-12-13T00:00:00.000Z",
      diagram: parseDiagram({
        name: "legacy",
        title: "Legacy",
        nodes: [{ id: "brand", label: "Brand", evidence: ["src/brand.ts:3"] }],
      }),
    });
    const result = await client.callTool({
      name: "draw_plan",
      arguments: { ...plan, name: "legacy" },
    });
    assert.equal(result.isError, true);
    assert.equal(
      textOf(result),
      "'legacy' is an older diagram in project 'shop'; give the plan another name.",
    );
    assert.equal(await store.plans.load("shop", "legacy"), undefined);
  });

  it("replaces the decisions of a saved plan and keeps its views", async () => {
    await client.callTool({ name: "draw_plan", arguments: plan });
    published = [];
    const result = await client.callTool({
      name: "update_plan",
      arguments: {
        name: "public-session",
        decisions: [{ id: "agents", text: "Separate agents?", blocks: ["lock"] }],
      },
    });
    assert.equal(result.isError, undefined);
    const saved = await store.plans.load("shop", "public-session");
    assert.deepEqual(saved?.plan.decisions, [
      { id: "agents", text: "Separate agents?", blocks: ["lock"] },
    ]);
    assert.deepEqual(
      saved?.plan.views.map((view) => view.id),
      ["exchange", "journey", "server", "page"],
    );
    assert.equal(published.length, 1);
  });

  it("adds a view at the end, replaces one by its id and removes another", async () => {
    await client.callTool({ name: "draw_plan", arguments: plan });
    const result = await client.callTool({
      name: "update_plan",
      arguments: {
        name: "public-session",
        views: [
          { ...sequenceView, question: "What does the browser send to book?" },
          conceptView,
        ],
        removeViews: ["page", "server"],
        decisions: [],
      },
    });
    assert.equal(result.isError, undefined);
    const saved = await store.plans.load("shop", "public-session");
    assert.deepEqual(
      saved?.plan.views.map((view) => [view.id, view.question]),
      [
        ["exchange", "What does the browser send to book?"],
        ["journey", "What does a visitor go through to reach a call?"],
        ["owners", "Who owns each record of a public booking?"],
      ],
    );
  });

  it("refuses to remove a view the plan does not have and keeps the saved plan", async () => {
    await client.callTool({ name: "draw_plan", arguments: plan });
    const result = await client.callTool({
      name: "update_plan",
      arguments: { name: "public-session", removeViews: ["ghost"] },
    });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /there is no view 'ghost' to remove/);
    assert.equal((await store.plans.load("shop", "public-session"))?.plan.views.length, 4);
  });

  it("says to draw first when updating a plan that does not exist", async () => {
    const result = await client.callTool({
      name: "update_plan",
      arguments: { name: "nothing", title: "Nothing" },
    });
    assert.equal(result.isError, true);
    assert.equal(
      textOf(result),
      "No plan named 'nothing' in project 'shop'. Create it with draw_plan.",
    );
  });

  it("keeps the plan saved when the canvas cannot be reached", async () => {
    publishError = new Error("the canvas server did not answer on port 4870 within 5 s");
    const result = await client.callTool({
      name: "draw_plan",
      arguments: { ...plan, name: "offline" },
    });
    assert.equal(result.isError, undefined);
    assert.match(
      textOf(result),
      /^Saved 'offline', but the canvas is not reachable: the canvas server did not answer/,
    );
    assert.equal(
      (await store.plans.load("shop", "offline"))?.plan.title,
      "Public session booking",
    );
  });

  it("reads a plan back as JSON", async () => {
    await client.callTool({ name: "draw_plan", arguments: plan });
    const result = await client.callTool({
      name: "get_plan",
      arguments: { name: "public-session" },
    });
    const saved = JSON.parse(textOf(result));
    assert.equal(saved.title, "Public session booking");
    assert.equal(saved.views[0].question, "Who sends what when a visitor books?");
    assert.equal(saved.views[0].messages[0].status, "proposed");
    const missing = await client.callTool({
      name: "get_plan",
      arguments: { name: "nothing" },
    });
    assert.equal(missing.isError, true);
  });

  it("lists the plans, the older diagrams and a plan saved in the layer format as unreadable", async () => {
    await writeFile(
      join(home, "plans", "shop", "layers.json"),
      JSON.stringify({
        project: "shop",
        root: "/work/shop",
        updatedAt: "2026-12-13T00:00:00.000Z",
        plan: {
          name: "layers",
          title: "Layers",
          views: { dataFlow: { participants: [], messages: [] } },
          questions: [],
        },
      }),
    );
    const result = await client.callTool({ name: "list_plans", arguments: {} });
    const lines = textOf(result).split("\n");
    assert.deepEqual(
      lines.slice(0, 3).map((line) => line.split(":")[0]),
      ["offline", "public-session", "Older diagrams, read-only"],
    );
    assert.equal(lines[2], "Older diagrams, read-only: legacy");
    assert.match(
      lines.slice(3).join("\n"),
      /^Unreadable file: .*plans\/shop\/layers\.json: .*expected array.*\n {2}→ at views$/,
    );
    await rm(join(home, "plans", "shop", "layers.json"));
  });

  it("says when the project has no plans yet", async () => {
    const emptyClient = await connect({ root: "/work/empty", project: "empty" });
    const result = await emptyClient.callTool({ name: "list_plans", arguments: {} });
    assert.equal(textOf(result), "No plans yet in project 'empty'.");
  });

  describe("origin", () => {
    const session = "8f0c2b1e-5d7a-4c3e-9b6f-2a1d0e9c8b7a";
    const drawIn = async (options: Parameters<typeof connect>[0]) => {
      const agentClient = await connect({ root: "/work/agents", project: "agents", ...options });
      await agentClient.callTool({ name: "draw_plan", arguments: plan });
      return (await store.plans.load("agents", "public-session"))?.origin;
    };

    it("saves the Claude Code session that drew the plan and shows it to the canvas", async () => {
      assert.deepEqual(await drawIn({ claudeSession: session }), {
        agent: "claude",
        session,
      });
      assert.deepEqual(published[0]?.origin, { agent: "claude", session });
    });

    it("saves Codex without a session, even when it runs inside a Claude Code shell", async () => {
      assert.deepEqual(
        await drawIn({ clientName: "codex-mcp-client", claudeSession: session }),
        { agent: "codex" },
      );
    });

    it("drops a session id that could break the resume command", async () => {
      assert.deepEqual(await drawIn({ claudeSession: "x; rm -rf ~" }), {
        agent: "claude",
      });
    });
  });

  describe("get_focus", () => {
    const readFocus = async () => {
      const result = await client.callTool({ name: "get_focus", arguments: {} });
      return { result, text: textOf(result) };
    };

    it("describes the selected item with the question of its view, its cited file and the decisions that block it", async () => {
      await client.callTool({ name: "draw_plan", arguments: plan });
      focus = { sceneKey: "shop/public-session", view: "exchange", nodeId: "lock" };
      const { result, text } = await readFocus();
      assert.equal(result.isError, undefined);
      const answer = JSON.parse(text);
      assert.deepEqual(answer.plan, {
        name: "public-session",
        title: "Public session booking",
        project: "shop",
        root: "/work/shop",
      });
      const exchange = {
        id: "exchange",
        question: "Who sends what when a visitor books?",
        form: "sequence",
      };
      assert.deepEqual(answer.view, exchange);
      assert.deepEqual(answer.selected.view, exchange);
      assert.equal(answer.selected.label, "Lock the visitor");
      assert.deepEqual(answer.selected.file, { path: "api/src/lock.ts", line: 4 });
      assert.deepEqual(answer.selected.decisions, [
        { number: 2, text: "Is 200 bookings an hour enough?" },
      ]);
      assert.equal(answer.content.decisions.length, 4);
    });

    it("names the item's own view when the canvas shows another one", async () => {
      focus = { sceneKey: "shop/public-session", view: "overview", nodeId: "pick-agent" };
      const answer = JSON.parse((await readFocus()).text);
      assert.deepEqual(answer.view, { id: "overview" });
      assert.deepEqual(answer.selected.view, {
        id: "server",
        question: "What does the server do with a public booking?",
        form: "pipeline",
      });
    });

    it("returns the view and the plan when no item, or an item no longer drawn, is selected", async () => {
      focus = { sceneKey: "shop/public-session", view: "overview" };
      const plain = JSON.parse((await readFocus()).text);
      assert.deepEqual(plain.view, { id: "overview" });
      assert.equal("selected" in plain, false);
      focus = { sceneKey: "shop/public-session", view: "exchange", nodeId: "gone" };
      const answer = JSON.parse((await readFocus()).text);
      assert.equal("selected" in answer, false);
      assert.equal(answer.content.title, "Public session booking");
    });

    it("still describes a box of an older diagram", async () => {
      focus = { sceneKey: "shop/legacy", nodeId: "brand" };
      const answer = JSON.parse((await readFocus()).text);
      assert.equal(answer.diagram.name, "legacy");
      assert.equal(answer.selected.label, "Brand");
      assert.deepEqual(answer.selected.file, { path: "src/brand.ts", line: 3 });
      assert.deepEqual(answer.selected.edges, []);
    });

    it("lists the project's plans when nothing is selected", async () => {
      const { result, text } = await readFocus();
      assert.equal(result.isError, undefined);
      assert.match(
        text,
        /^Nothing is selected on the canvas\.\noffline: Public session booking \(updated [^)]+\)\npublic-session: /,
      );
    });

    it("reports a canvas it cannot reach", async () => {
      focusError = new Error("port 4870 is used by another program; set MCDRAW_PORT to a free port");
      const { result, text } = await readFocus();
      assert.equal(result.isError, true);
      assert.equal(
        text,
        "The canvas is not reachable: port 4870 is used by another program; set MCDRAW_PORT to a free port",
      );
    });

    it("keeps other projects and sibling worktrees out of focus responses", async () => {
      const sibling = await connect({ root: "/another/shop" });
      for (const sceneKey of ["shop/public-session", "shop/legacy", "other/secret"]) {
        focus = { sceneKey };
        const response = await sibling.callTool({ name: "get_focus", arguments: {} });
        assert.equal(response.isError, true);
        assert.equal(textOf(response), "The selection is unavailable in this project.");
      }
    });

    it("reports a selected plan that is no longer saved", async () => {
      focus = { sceneKey: "shop/deleted" };
      const { result, text } = await readFocus();
      assert.equal(result.isError, true);
      assert.equal(
        text,
        "The selection is unavailable in this project.",
      );
    });
  });
});
