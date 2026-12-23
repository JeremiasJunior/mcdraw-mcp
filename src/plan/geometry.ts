import type { Box, Point } from "../diagram/layout.ts";
import { measureLine, textHeight } from "../diagram/text.ts";
import type { ConceptNode } from "./schema.ts";

export type ConceptGraph = {
  nodes: Record<string, Box>;
  areas: Record<string, Box>;
  links: Record<string, Point[]>;
};

export type ConceptLayouts = Record<string, ConceptGraph>;

// The hosted viewer expects one line of text with 14px padding on each side.
export const conceptNodeSize = (node: ConceptNode) => ({
  width: Math.max(160, 28 + measureLine(node.label, 18, "hand")),
  height: 28 + textHeight([""], 18),
});
