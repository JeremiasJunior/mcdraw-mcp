import { z } from "zod";
import { strategy, selectedPRs } from "./cloud/mappingSchema.ts";
import { preferences } from "./cloud/automation.ts";
import {
  analysisSchema,
  linkActions,
  type TrackingInput,
} from "./cloud/tracking.ts";
import type { createPublisher } from "./cloud/publisher.ts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  type Diagram,
  diagramNameSchema,
  sessionIdSchema,
} from "./diagram/schema.ts";
import { parseFileEvidence } from "./fileEvidence.ts";
import {
  decisionsBlocking,
  findItem,
  findView,
  listMissingEvidence,
} from "./plan/relevance.ts";
import { planScene } from "./plan/scene.ts";
import {
  applyPlanChanges,
  type Plan,
  type PlanRecord,
  parsePlan,
  planChangesSchema,
  planSchema,
} from "./plan/schema.ts";
import type { Focus, Origin, PublishedPlanScene } from "./protocol.ts";
import type { Store } from "./store.ts";

type McpServerOptions = {
  root: string;
  implementation?: Awaited<
    ReturnType<typeof createPublisher>
  >["implementation"];
  project: string;
  store: Store;
  publish: (scene: PublishedPlanScene) => Promise<string | { message: string }>;
  readFocus: () => Promise<Focus | undefined>;
  claudeSession?: string;
  version: string;
};

export const instructions = `mcdraw draws one diagram with an overview and views in reading order.
Preserve the user's requested topics, order, language and explicit formats. Use tabs for named topics and give multiple drawings in one topic short subtab labels. Keep them together under one link. When no topics are requested choose only the useful questions. If a size limit prevents publishing, offer alternatives before splitting. Each view answers one question the reader has about this plan.
Draw one when a plan has more than three moving parts, before asking the user to approve it.
Start from the questions, not from the layers: write the questions the reader needs answered to understand and approve this plan, most important first, such as 'Who owns each piece of content?' or 'Why does the upload fail today?'. Split frontend from backend only when the reader asks about one of them.
Give each view the form that answers its question: concept for things and how they relate (ownership, the problem, what depends on what), journey for the screens a person goes through, pipeline for what each endpoint does step by step, tree for which pieces a page has and who uses whom, sequence for who sends what to whom, entities for tables, their fields and how they relate.
Give every item a status: existing (in the code; cite it in evidence as path/to/file.ts:42 or a URL), changed (in the code, and the plan changes it), proposed (the plan adds it). Draw an existing item when the question needs it, even if the plan does not touch it.
Put every open decision in decisions and point blocks at the items it blocks; never draw a decision as an item.
Keep labels short and move the detail into description. Mark folded the items the question does not need; mcdraw puts them in a '+N more' group the user can open. When mcdraw refuses a view for showing too much, split its question in two or fold what the question does not need.
Change a plan with update_plan instead of drawing it again, so the user sees the same views evolve.
Call get_focus to see the plan, the view and the item the user has open on the canvas.`;

const textResult = (text: string, isError = false) => ({
  content: [{ type: "text" as const, text }],
  ...(isError ? { isError: true } : {}),
});

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const originFor = (
  clientName: string | undefined,
  claudeSession: string | undefined,
): Origin | undefined => {
  if (clientName?.includes("codex")) {
    return { agent: "codex" };
  }
  if (claudeSession === undefined) {
    return undefined;
  }
  return sessionIdSchema.safeParse(claudeSession).success
    ? { agent: "claude", session: claudeSession }
    : { agent: "claude" };
};

const describeNode = (diagram: Diagram, nodeId: string) => {
  const node = diagram.nodes.find((candidate) => candidate.id === nodeId);
  if (!node) {
    return undefined;
  }
  const otherNode = (id: string) => ({
    id,
    label: diagram.nodes.find((candidate) => candidate.id === id)?.label,
  });
  const edges = diagram.edges.flatMap((edge) => {
    const { id, label, status } = edge;
    if (edge.from === nodeId) {
      return [
        { id, direction: "out", other: otherNode(edge.to), label, status },
      ];
    }
    if (edge.to === nodeId) {
      return [
        { id, direction: "in", other: otherNode(edge.from), label, status },
      ];
    }
    return [];
  });
  const file = node.evidence.map(parseFileEvidence).find(Boolean);
  return { ...node, file, edges };
};

const describeView = (plan: Plan, id: string) => {
  const view = findView(plan, id);
  if (!view) return { id };
  const tab = plan.tabs?.find((t) => t.views.some((ref) => ref.id === id));
  const label = tab?.views.find((ref) => ref.id === id)?.label;
  return {
    id,
    question: view.question,
    form: view.form,
    ...(tab && {
      tab: { id: tab.id, label: tab.label },
      label: label ?? view.question,
    }),
  };
};

const describeItem = (plan: Plan, id: string) => {
  const found = findItem(plan, id);
  if (!found) {
    return undefined;
  }
  const file = found.item.evidence.map(parseFileEvidence).find(Boolean);
  const decisions = decisionsBlocking(plan, id).map(({ decision, number }) => ({
    number,
    text: decision.text,
  }));
  return {
    view: describeView(plan, found.view.id),
    ...found.item,
    file,
    decisions,
  };
};

export const createMcpServer = ({
  root,
  project,
  store,
  implementation,
  publish,
  readFocus,
  claudeSession,
  version,
}: McpServerOptions) => {
  const server = new McpServer({ name: "mcdraw", version }, { instructions });

  if (implementation) {
    const common = {
      diagramId: z
        .string()
        .regex(/^[a-zA-Z0-9]{20}$/)
        .describe("ID after /d/ in the hosted diagram URL"),
      version: z.number().int().positive().optional(),
    };
    async function call(
      id: string,
      input: Omit<TrackingInput, "action">,
      read: "status" | "version" | "comparison" | "progress" = "status",
    ) {
      try {
        return textResult(
          JSON.stringify(
            await implementation!(
              root,
              id,
              { ...input, action: "implementation" },
              read,
            ),
          ),
        );
      } catch (e) {
        return textResult(messageOf(e), true);
      }
    }
    for (const name of [
      "get_tracking_settings",
      "get_analysis_status",
    ] as const) {
      server.registerTool(
        name,
        {
          description:
            name === "get_tracking_settings"
              ? "Read effective local PR preferences and scope."
              : "Read PR analysis progress, previous result and freshness.",
          inputSchema: common,
        },
        ({ diagramId, version }) => call(diagramId, { version }, "progress"),
      );
    }
    server.registerTool(
      "set_tracking_settings",
      {
        description:
          "Set the preferred CLI for explicitly requested manual analyses. Git layer updates never invoke it. Inherit clears the diagram override.",
        inputSchema: {
          ...common,
          scope: z.enum(["project", "diagram", "inherit"]),
          value: preferences
            .refine(
              (p) => p.mode === "manual",
              "Only manual analysis is supported",
            )
            .optional(),
        },
      },
      ({ diagramId, version, scope, value }) =>
        call(diagramId, {
          version,
          control: { kind: "settings", scope, value },
        }),
    );
    const mappingInput = {
      ...common,
      provider: preferences.shape.agent,
      prs: selectedPRs,
      strategy: strategy.default("balanced"),
    };
    server.registerTool(
      "estimate_mapping",
      {
        description:
          "Estimate tokens for mapping a PR. No provider call. Show the estimate and explain that the selected provider will receive diagram context and PR excerpts before asking to start.",
        inputSchema: mappingInput,
      },
      ({ diagramId, version, provider, prs, strategy }) =>
        call(diagramId, {
          version,
          refresh: true,
          mapping: { kind: "estimate", provider, prs, strategy },
        }),
    );
    server.registerTool(
      "map_pull_request",
      {
        description:
          "Only after explicit consent, map the estimated PR selection to the diagram with the quote from estimate_mapping. Uses the chosen CLI quota. Poll get_analysis_status for mappingJob.",
        inputSchema: {
          ...mappingInput,
          quote: z.string().regex(/^[a-f0-9]{64}$/),
        },
      },
      ({ diagramId, version, provider, prs, strategy, quote }) =>
        call(diagramId, {
          version,
          refresh: true,
          mapping: { kind: "start", provider, prs, strategy, quote },
        }),
    );
    server.registerTool(
      "cancel_mapping",
      {
        description:
          "Cancel the current mapping job by ID. Already submitted requests may consume quota.",
        inputSchema: { ...common, job: z.string().uuid() },
      },
      ({ diagramId, version, job }) =>
        call(diagramId, { version, mapping: { kind: "cancel", job } }),
    );
    server.registerTool(
      "analyze_pull_request",
      {
        description:
          "Start an asynchronous PR review only at the user's request. This uses the selected agent account. Reuse a completed review unless force is true.",
        inputSchema: {
          ...common,
          agent: preferences.shape.agent.optional(),
          force: z.boolean().optional(),
        },
      },
      ({ diagramId, version, agent, force }) =>
        call(diagramId, { version, control: { kind: "start", agent, force } }),
    );
    server.registerTool(
      "cancel_analysis",
      {
        description: "Cancel a queued or running PR review.",
        inputSchema: common,
      },
      ({ diagramId, version }) =>
        call(diagramId, { version, control: { kind: "cancel" } }),
    );
    server.registerTool(
      "link_pull_request",
      {
        description:
          "Add a GitHub PR from this repository by URL or number and make it primary. Other links stay. Use primary, remove or dismiss with a PR number. unlink removes the primary.",
        inputSchema: {
          ...common,
          ...linkActions,
        },
      },
      ({ diagramId, ...args }) =>
        [
          args.link,
          args.unlink,
          args.remove,
          args.primary,
          args.dismiss,
        ].filter(Boolean).length === 1
          ? call(diagramId, args)
          : textResult("Choose one PR action.", true),
    );
    server.registerTool(
      "get_implementation_status",
      {
        description:
          "List linked PRs, primary PR, suggestions (candidates), worktree, local changes and review freshness. Suggestions need confirmation.",
        inputSchema: common,
      },
      ({ diagramId, version }) => call(diagramId, { version, refresh: true }),
    );
    server.registerTool(
      "list_diagram_versions",
      {
        description:
          "List up to 50 version numbers ending at version (defaults to latest).",
        inputSchema: common,
      },
      ({ diagramId, version }) => call(diagramId, { version }, "version"),
    );
    server.registerTool(
      "get_comparison",
      {
        description:
          "Read the selected diagram, reports and source fingerprints. Compare PR base...head or local worktree against that diagram.",
        inputSchema: common,
      },
      ({ diagramId, version }) =>
        call(diagramId, { version, refresh: true }, "comparison"),
    );
    server.registerTool(
      "update_comparison",
      {
        description:
          "Save a local interpretation for one layer without modifying the diagram. Use the fingerprint from get_comparison. Cite files or tests for observed behavior.",
        inputSchema: { ...common, ...analysisSchema.shape },
      },
      ({ diagramId, version, ...analysis }) =>
        call(diagramId, { version, analysis, refresh: true }),
    );
  }
  const show = async (plan: Plan) => {
    const origin = originFor(
      server.server.getClientVersion()?.name,
      claudeSession,
    );
    const record: PlanRecord = {
      project,
      root,
      updatedAt: new Date().toISOString(),
      ...(origin ? { origin } : {}),
      plan,
    };
    await store.plans.save(record);
    const lines: string[] = [];
    try {
      const url = await publish(planScene(record));
      lines.push(
        typeof url === "string" ? `Drew '${plan.name}' at ${url}` : url.message,
      );
    } catch (error) {
      lines.push(
        `Saved '${plan.name}', but the canvas is not reachable: ${messageOf(error)}`,
      );
    }
    const missing = listMissingEvidence(plan);
    if (missing.length > 0) {
      lines.push(
        `These existing or changed items cite no evidence; add a file:line or URL, or mark them proposed: ${missing.join(", ")}`,
      );
    }
    return textResult(lines.join("\n"));
  };

  const missingPlan = (name: string) =>
    textResult(
      `No plan named '${name}' in project '${project}'. Create it with draw_plan.`,
      true,
    );

  const listPlans = async () => {
    const plans = await store.plans.list(project);
    const diagrams = await store.diagrams.list(project);
    const lines = plans.records
      .filter((record) => record.root === root)
      .map(
        (record) =>
          `${record.plan.name}: ${record.plan.title} (updated ${record.updatedAt})`,
      );
    if (lines.length === 0) {
      lines.push(`No plans yet in project '${project}'.`);
    }
    if (diagrams.records.length > 0) {
      lines.push(
        `Older diagrams, read-only: ${diagrams.records.map((record) => record.diagram.name).join(", ")}`,
      );
    }
    for (const problem of [...plans.problems, ...diagrams.problems]) {
      lines.push(`Unreadable file: ${problem}`);
    }
    return lines;
  };

  server.registerTool(
    "draw_plan",
    {
      title: "Draw plan",
      description:
        "Create or replace a plan and show it on the canvas. Give each question a view. Group views by requested topic using tabs, in reading order.",
      inputSchema: planSchema.shape,
    },
    async (input) => {
      const existing = await store.plans.load(project, input.name);
      if (existing && existing.root !== root) {
        return textResult(
          "Another project folder already uses this plan name. Choose a different name.",
          true,
        );
      }
      if (await store.diagrams.load(project, input.name)) {
        return textResult(
          `'${input.name}' is an older diagram in project '${project}'; give the plan another name.`,
          true,
        );
      }
      return show(parsePlan(input));
    },
  );

  server.registerTool(
    "update_plan",
    {
      title: "Update plan",
      description:
        "Replace, add or remove views of a saved plan, or replace its decisions; views left out keep their content. Supply the full tabs list when changing topic order, names or membership. Keep existing view and item ids.",
      inputSchema: planChangesSchema.shape,
    },
    async (changes) => {
      const record = await store.plans.load(project, changes.name);
      if (!record || record.root !== root) {
        return missingPlan(changes.name);
      }
      return show(applyPlanChanges(record.plan, changes));
    },
  );

  server.registerTool(
    "get_plan",
    {
      title: "Get plan",
      description: "Read a plan of this project as JSON.",
      inputSchema: { name: diagramNameSchema },
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      const record = await store.plans.load(project, name);
      if (!record || record.root !== root) {
        return missingPlan(name);
      }
      return textResult(JSON.stringify(record.plan, null, 2));
    },
  );

  server.registerTool(
    "list_plans",
    {
      title: "List plans",
      description: "List the plans saved for this project.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => textResult((await listPlans()).join("\n")),
  );

  server.registerTool(
    "get_focus",
    {
      title: "Get focus",
      description:
        "Read what the user is looking at on the canvas: the open plan, the view with the question it answers, the item they selected with its cited file and the decisions that block it, and the whole plan as JSON.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      let focus: Focus | undefined;
      try {
        focus = await readFocus();
      } catch (error) {
        return textResult(
          `The canvas is not reachable: ${messageOf(error)}`,
          true,
        );
      }
      if (!focus) {
        return textResult(
          ["Nothing is selected on the canvas.", ...(await listPlans())].join(
            "\n",
          ),
        );
      }
      const [focusProject = "", name = ""] = focus.sceneKey.split("/");
      const unavailable = () =>
        textResult("The selection is unavailable in this project.", true);
      if (focusProject !== project) return unavailable();
      const planRecord = await store.plans.load(focusProject, name);
      if (planRecord && planRecord.root !== root) return unavailable();
      if (planRecord) {
        const { plan } = planRecord;
        return textResult(
          JSON.stringify(
            {
              plan: {
                name: plan.name,
                title: plan.title,
                project: planRecord.project,
                root: planRecord.root,
                origin: planRecord.origin,
              },
              view: focus.view ? describeView(plan, focus.view) : undefined,
              selected: focus.nodeId
                ? describeItem(plan, focus.nodeId)
                : undefined,
              content: plan,
            },
            null,
            2,
          ),
        );
      }
      const record = await store.diagrams.load(focusProject, name);
      if (!record || record.root !== root) return unavailable();
      const { diagram } = record;
      return textResult(
        JSON.stringify(
          {
            diagram: {
              name: diagram.name,
              title: diagram.title,
              project: record.project,
              root: record.root,
              origin: record.origin,
            },
            selected: focus.nodeId
              ? describeNode(diagram, focus.nodeId)
              : undefined,
            plan: diagram,
          },
          null,
          2,
        ),
      );
    },
  );

  return server;
};
