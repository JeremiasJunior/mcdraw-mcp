import { z } from "zod";
import type { Origin } from "../protocol.ts";

export const identifier = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/, "use letters, digits, '_' or '-'");

const statusSchema = z
  .enum(["existing", "proposed", "open"])
  .describe(
    "existing: already in the code; proposed: what the plan adds; open: undecided",
  );

export const evidenceSchema = z
  .string()
  .min(1)
  .describe(
    "Where the claim comes from: a repo-relative 'path/to/file.ts:42' or an https URL",
  );

const fieldSchema = z.object({
  name: z.string().min(1),
  type: z.string().optional(),
  status: statusSchema.default("existing"),
});

const nodeSchema = z.object({
  id: identifier,
  label: z.string().min(1),
  kind: z
    .enum(["entity", "screen", "service", "concept", "question"])
    .default("concept")
    .describe(
      "entity: a table or record with fields; screen: a page or UI; service: code that runs; concept: an idea; question: an open decision",
    ),
  status: statusSchema.default("existing"),
  description: z.string().optional(),
  fields: z
    .array(fieldSchema)
    .default([])
    .describe("Only drawn for entity nodes"),
  group: identifier
    .optional()
    .describe("Id of the group box this node sits in"),
  evidence: z.array(evidenceSchema).default([]),
});

const edgeSchema = z.object({
  id: identifier.optional(),
  from: identifier,
  to: identifier,
  label: z.string().optional(),
  status: statusSchema.default("existing"),
  evidence: z.array(evidenceSchema).default([]),
});

const groupSchema = z.object({
  id: identifier,
  label: z.string().min(1),
});

export const diagramNameSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9-]*$/,
    "use lowercase letters, digits and '-', starting with a letter or digit",
  )
  .describe("File name of the diagram, e.g. 'brand-cms'");

export const diagramSchema = z.object({
  name: diagramNameSchema,
  title: z.string().min(1),
  direction: z.enum(["down", "right"]).default("down"),
  groups: z.array(groupSchema).default([]),
  nodes: z.array(nodeSchema).min(1),
  edges: z.array(edgeSchema).default([]),
});

export type Status = z.infer<typeof statusSchema>;
export type DiagramNode = z.infer<typeof nodeSchema>;
export type DiagramEdge = z.infer<typeof edgeSchema> & { id: string };
export type DiagramGroup = z.infer<typeof groupSchema>;
export type Diagram = Omit<z.infer<typeof diagramSchema>, "edges"> & {
  edges: DiagramEdge[];
};

export class DiagramError extends Error {}

const findDuplicates = (values: string[]) =>
  [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];

const assignEdgeIds = (edges: z.infer<typeof edgeSchema>[]): DiagramEdge[] => {
  const used = new Set(edges.flatMap((edge) => (edge.id ? [edge.id] : [])));
  return edges.map((edge) => {
    if (edge.id) {
      return { ...edge, id: edge.id };
    }
    const base = `${edge.from}-to-${edge.to}`;
    let id = base;
    for (let suffix = 2; used.has(id); suffix += 1) {
      id = `${base}-${suffix}`;
    }
    used.add(id);
    return { ...edge, id };
  });
};

export const parseDiagram = (input: unknown): Diagram => {
  const parsed = diagramSchema.safeParse(input);
  if (!parsed.success) {
    throw new DiagramError(z.prettifyError(parsed.error));
  }
  const diagram = { ...parsed.data, edges: assignEdgeIds(parsed.data.edges) };
  const problems: string[] = [];
  const nodeIds = diagram.nodes.map((node) => node.id);
  const groupIds = diagram.groups.map((group) => group.id);
  for (const id of findDuplicates(nodeIds)) {
    problems.push(`node id '${id}' is used more than once`);
  }
  for (const id of findDuplicates(groupIds)) {
    problems.push(`group id '${id}' is used more than once`);
  }
  for (const id of findDuplicates(diagram.edges.map((edge) => edge.id))) {
    problems.push(`edge id '${id}' is used more than once`);
  }
  for (const node of diagram.nodes) {
    if (node.group && !groupIds.includes(node.group)) {
      problems.push(`node '${node.id}' is in unknown group '${node.group}'`);
    }
  }
  for (const edge of diagram.edges) {
    for (const end of [edge.from, edge.to]) {
      if (!nodeIds.includes(end)) {
        problems.push(`edge '${edge.id}' points to unknown node '${end}'`);
      }
    }
  }
  if (problems.length > 0) {
    throw new DiagramError(problems.join("\n"));
  }
  return diagram;
};

export const sessionIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9-]+$/, "use letters, digits or '-'");

export const originSchema: z.ZodType<Origin> = z.discriminatedUnion("agent", [
  z.object({ agent: z.literal("claude"), session: sessionIdSchema.optional() }),
  z.object({ agent: z.literal("codex") }),
]);

export type DiagramRecord = {
  project: string;
  root: string;
  updatedAt: string;
  origin?: Origin;
  diagram: Diagram;
};
