import type { Pull } from "./tracking.ts";

// Trace each tip to its root. Shared prefixes belong to each independent tip.
// Neither a reused branch name nor two refs at the same SHA prove a dependency.
export function stacks(pulls: Pull[]) {
  const open = pulls.filter(
    (p) => p.state === "OPEN" && !p.isCrossRepository && !p.refreshError,
  );
  const parent = new Map<number, number>();
  for (const child of open) {
    const candidates = open.filter((p) => p.headRefName === child.baseRefName);
    const p = candidates[0];
    if (p && candidates.length === 1 && p.headRefOid === child.baseRefOid)
      parent.set(child.number, p.number);
  }
  const bases = new Set(parent.values());
  const chains: number[][] = [];
  for (const tip of open) {
    if (bases.has(tip.number)) continue;
    const chain = [tip.number];
    let n = parent.get(tip.number);
    while (n && !chain.includes(n)) {
      chain.unshift(n);
      n = parent.get(n);
    }
    if (!n && chain.length > 1) chains.push(chain);
  }
  return chains;
}

// Read only visible labels and questions. Do not mine citations, code or IDs.
export function diagramTopics(plan: unknown) {
  const labels: string[] = [];
  function visit(value: unknown) {
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (key === "evidence") continue;
      if (
        typeof child === "string" &&
        ["question", "label", "tab"].includes(key)
      )
        labels.push(child);
      else if (typeof child === "object") visit(child);
    }
  }
  visit(plan);
  return labels.join(" ");
}
