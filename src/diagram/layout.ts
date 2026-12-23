import ELK, {
  type ElkExtendedEdge,
  type ElkNode,
} from "elkjs/lib/elk.bundled.js";
import { measureLine, measureLines, textHeight, wrapText } from "./text.ts";

export type Point = { x: number; y: number };

export type Box = Point & { width: number; height: number };

type Size = { width: number; height: number };

type Graph = {
  direction: "down" | "right";
  nodes: { id: string; group?: string | undefined }[];
  groups: { id: string; label: string }[];
  edges: { id: string; from: string; to: string; label?: string | undefined }[];
};

type Layout = {
  nodes: Map<string, Box>;
  groups: Map<string, Box>;
  edges: Map<string, Point[]>;
  width: number;
  height: number;
};

const edgeLabelSize = 16;
const groupLabelSize = 16;
const groupLabelInset = 16;
const edgeLabelWidth = 180;
const groupTopPadding = 48;
const groupPadding = 24;

const elk = new ELK.default();

const nodeKey = (id: string) => `node:${id}`;
const groupKey = (id: string) => `group:${id}`;
const edgeKey = (id: string) => `edge:${id}`;

const toBox = (shape: ElkNode): Box => ({
  x: shape.x ?? 0,
  y: shape.y ?? 0,
  width: shape.width ?? 0,
  height: shape.height ?? 0,
});

const toPoints = (edge: ElkExtendedEdge) =>
  (edge.sections ?? []).flatMap((section, index) => [
    ...(index === 0 ? [section.startPoint] : []),
    ...(section.bendPoints ?? []),
    section.endPoint,
  ]);

export const layoutDiagram = async (
  diagram: Graph,
  sizes: Map<string, Size>,
): Promise<Layout> => {
  const toElkNode = (id: string): ElkNode => {
    const size = sizes.get(id);
    if (!size) {
      throw new Error(`no size for node '${id}'`);
    }
    return { id: nodeKey(id), ...size };
  };
  const ungrouped = diagram.nodes
    .filter((node) => !node.group)
    .map((node) => toElkNode(node.id));
  const groups = diagram.groups.map(
    (group): ElkNode => ({
      id: groupKey(group.id),
      layoutOptions: {
        "elk.padding": `[top=${groupTopPadding},left=${groupPadding},bottom=${groupPadding},right=${groupPadding}]`,
        "elk.nodeSize.constraints": "MINIMUM_SIZE",
        "elk.nodeSize.minimum": `(${measureLine(group.label, groupLabelSize, "hand") + groupLabelInset * 2},0)`,
      },
      children: diagram.nodes
        .filter((node) => node.group === group.id)
        .map((node) => toElkNode(node.id)),
    }),
  );
  const edges = diagram.edges.map((edge): ElkExtendedEdge => {
    const labelLines = edge.label
      ? wrapText(edge.label, edgeLabelSize, "hand", edgeLabelWidth)
      : [];
    return {
      id: edgeKey(edge.id),
      sources: [nodeKey(edge.from)],
      targets: [nodeKey(edge.to)],
      labels: edge.label
        ? [
            {
              text: edge.label,
              width: measureLines(labelLines, edgeLabelSize, "hand") + 16,
              height: textHeight(labelLines, edgeLabelSize) + 8,
            },
          ]
        : [],
    };
  });

  const input: ElkNode = {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": diagram.direction === "right" ? "RIGHT" : "DOWN",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      "elk.json.shapeCoords": "ROOT",
      "elk.json.edgeCoords": "ROOT",
      "elk.edgeLabels.placement": "CENTER",
      "elk.spacing.nodeNode": "60",
      "elk.spacing.edgeNode": "30",
      "elk.spacing.edgeEdge": "20",
      "elk.layered.spacing.nodeNodeBetweenLayers": "90",
      "elk.layered.spacing.edgeNodeBetweenLayers": "30",
      "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
    },
    children: [...ungrouped, ...groups],
    edges,
  };
  const graph = await elk.layout(input);

  const layout: Layout = {
    nodes: new Map(),
    groups: new Map(),
    edges: new Map(),
    width: graph.width ?? 0,
    height: graph.height ?? 0,
  };
  for (const child of graph.children ?? []) {
    if (child.id.startsWith("group:")) {
      layout.groups.set(child.id.slice("group:".length), toBox(child));
      for (const grandchild of child.children ?? []) {
        layout.nodes.set(grandchild.id.slice("node:".length), toBox(grandchild));
      }
      continue;
    }
    layout.nodes.set(child.id.slice("node:".length), toBox(child));
  }
  for (const edge of graph.edges ?? []) {
    layout.edges.set(edge.id.slice("edge:".length), toPoints(edge));
  }
  return layout;
};
