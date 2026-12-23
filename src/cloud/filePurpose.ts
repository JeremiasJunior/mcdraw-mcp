import { parseFileEvidence } from "../fileEvidence.ts";
import type { GitMark } from "./visualGit.ts";

// Classify the role of a changed file separately from the item it touches.
// Prefer explicit documentation names over a surrounding test directory.
export type FilePurpose = "source" | "test" | "documentation" | "support";

export function filePurpose(path: string, hint?: FilePurpose): FilePurpose {
  const name = path.split("/").at(-1) ?? "";
  if (
    /^(?:readme|changelog|contributing|license|authors)(?:\.txt)?$|\.(?:mdx?|rst|adoc|asciidoc)$/i.test(
      name,
    )
  )
    return "documentation";
  if (
    /(^|\/)(?:tests?|specs?|__tests__|__mocks__|__snapshots__|fixtures?|e2e|integration-tests?)(?:\/|$)/i.test(
      path,
    ) ||
    /(?:^|[._-])(?:tests?|specs?|e2e|cy)(?:[._-]|$)/i.test(name) ||
    /^Test[A-Z].*\.[^.]+$/.test(name) ||
    /[a-z0-9](?:Tests?|Specs?)\.[^.]+$/.test(name)
  )
    return "test";
  if (/(?:^|\/)(?:docs?|documentation)(?:\/|$)/i.test(path))
    return "documentation";
  if (/(?:^|\/)(?:ci|\.github)(?:\/|$)|\.lock$/i.test(path)) return "support";
  return hint ?? "source";
}

export function linkedCitation(
  path: string,
  index: number,
  related: GitMark[],
) {
  return related.find(
    (m) =>
      m.citationIndexes?.includes(index) ??
      m.path === path.replace(/^\.\//, ""),
  );
}

export function firstFile(
  item: { evidence: string[] },
  excludeSupport = false,
  related: GitMark[] = [],
) {
  return item.evidence.findIndex((entry, index) => {
    const ref = parseFileEvidence(entry);
    if (!ref || !excludeSupport) return !!ref;
    const mark = linkedCitation(ref.path, index, related);
    return (
      filePurpose(ref.path, mark && filePurpose(mark.path, mark.purpose)) ===
      "source"
    );
  });
}
