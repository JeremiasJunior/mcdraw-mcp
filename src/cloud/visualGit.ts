import { implementationLinks } from "./implementationLinks.ts";
import { filePurpose, type FilePurpose } from "./filePurpose.ts";
import {
  changedLines,
  classify,
  schemaItems,
  type Changes,
  type Impact,
} from "./impact.ts";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { z } from "zod";
import { parseFileEvidence } from "../fileEvidence.ts";
import { listItems } from "../plan/relevance.ts";
import type { PublishedPlanScene } from "../protocol.ts";
import { hash } from "./firebase.ts";
import { safePath } from "./review.ts";
import {
  command,
  sameRepository,
  worktreesFor,
  type Tracking,
  type Run,
} from "./tracking.ts";

export const gitFile = z
  .object({
    action: z.literal("gitFile"),
    layer: z.enum(["pr", "local"]),
    version: z.number().int().positive(),
    item: z.string().min(1).max(128),
    index: z.number().int().nonnegative(),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

type Change = {
  path: string;
  before: string;
  kind: "added" | "deleted" | "modified" | "renamed";
};
export type GitMark = Change & {
  prNumber?: number;
  impact?: Impact;
  purpose?: FilePurpose;
  citationIndexes?: number[];
  item: string;
  layer: "pr" | "local";
  index: number;
  line?: number;
  fingerprint: string;
  version: number;
  base: string;
  head: string;
};
export type ReviewFile = GitMark & {
  group: "test" | "documentation" | "support" | "uncertain" | "unmapped";
};
export type GitIndex = {
  prNumber?: number;
  related?: GitMark[];
  other?: ReviewFile[];
  marks: GitMark[];
  total: number;
  base?: string;
  head?: string;
  error?: string;
};
export type GitLayers = Record<GitMark["layer"], GitIndex> & {
  additional?: GitIndex[];
};
export type GitSource = {
  path: string;
  text: string;
  before: string;
  line?: number;
};
const oid = z.string().regex(/^[a-f0-9]{40,64}$/);
const limit = 1024 * 1024;
const allowed = (p: string) =>
  safePath(p) && !p.includes("\ufffd") && !p.split("/").some((s) => !s);

function paths(raw: string) {
  const tokens = raw.split("\0");
  const files: Change[] = [];
  for (let i = 0; i < tokens.length && tokens[i]; ) {
    const status = tokens[i++]!,
      before = tokens[i++]!;
    const path = status.startsWith("R") ? tokens[i++]! : before;
    if (!path || !before) throw Error();
    if (allowed(path) && allowed(before))
      files.push({
        before,
        path,
        kind:
          status === "A"
            ? "added"
            : status === "D"
              ? "deleted"
              : status.startsWith("R")
                ? "renamed"
                : "modified",
      });
  }
  return files;
}
const diffArgs = [
  "diff",
  "--name-status",
  "-z",
  "--find-renames",
  "--no-ext-diff",
  "--no-textconv",
];
const empty = (error?: string): GitIndex => ({ marks: [], total: 0, error });

// Only cache name/status metadata for immutable GitHub ranges, never blobs.
const remoteRanges = new Map<
  string,
  {
    expires: number;
    range: { base: string; head: string; files: Change[]; truncated: boolean };
  }
>();
async function prChanges(root: string, state: Tracking, exec: Run) {
  const pull = state.pull!;
  const head = oid.parse(pull.headRefOid),
    target = oid.parse(pull.baseRefOid);
  try {
    const base = oid.parse(
      await exec(root, "git", ["merge-base", target, head]),
    );
    return {
      base,
      head,
      files: paths(await exec(root, "git", [...diffArgs, base, head, "--"])),
    };
  } catch {
    if (!state.repo) throw Error();
    const key = JSON.stringify([root, state.repo, target, head]);
    const cached = remoteRanges.get(key);
    if (cached && cached.expires > Date.now()) return cached.range;
    // Compare immutable commits. Request only metadata from the user's CLI.
    const raw = await exec(root, "gh", [
      "api",
      "repos/" + state.repo + "/compare/" + target + "..." + head,
      "--jq",
      "{base:.merge_base_commit.sha,files:[.files[]|{path:.filename,previous:.previous_filename,status:.status}]}",
    ]);
    const metadata = z
      .object({
        base: oid,
        files: z.array(
          z.object({
            path: z.string(),
            previous: z.string().nullish(),
            status: z.string(),
          }),
        ),
      })
      .parse(JSON.parse(raw));
    const files: Change[] = metadata.files.flatMap((f) => {
      const before = f.previous ?? f.path;
      if (!allowed(f.path) || !allowed(before)) return [];
      return [
        {
          path: f.path,
          before,
          kind:
            f.status === "added"
              ? "added"
              : f.status === "removed"
                ? "deleted"
                : f.status === "renamed"
                  ? "renamed"
                  : "modified",
        },
      ];
    });
    const range = {
      base: metadata.base,
      head,
      files,
      truncated: metadata.files.length >= 300,
    };
    if (remoteRanges.size >= 32)
      remoteRanges.delete(remoteRanges.keys().next().value!);
    remoteRanges.set(key, { range, expires: Date.now() + 120000 });
    return range;
  }
}

async function checkout(root: string, state: Tracking, exec: Run) {
  if (state.local.missing) throw Error();
  if (!state.local.worktree) return;
  const selected = (await worktreesFor(root, exec)).find(
    (w) => w.ref === state.local.branch,
  );
  if (!selected || !(await sameRepository(root, selected.path))) throw Error();
  const branch = await exec(selected.path, "git", [
    "symbolic-ref",
    "--short",
    "HEAD",
  ]);
  if (branch !== state.local.branch) throw Error();
  return realpath(selected.path);
}
async function localChanges(root: string, state: Tracking, exec: Run) {
  if (state.local.missing) throw Error();
  const cwd = await checkout(root, state, exec);
  const head = oid.parse(state.local.head);
  const base = oid.parse(state.pull?.headRefOid ?? head);
  const files = paths(
    await exec(cwd ?? root, "git", [
      ...diffArgs,
      base,
      ...(cwd ? [] : [head]),
      "--",
    ]),
  );
  if (cwd) {
    const untracked = await exec(cwd, "git", [
      "ls-files",
      "-z",
      "--others",
      "--exclude-standard",
    ]);
    // A staged deletion can have a replacement in the working tree. Keep
    // the original side instead of counting a deletion and a new file.
    const deleted = new Map(
      files.filter((f) => f.kind === "deleted").map((f) => [f.path, f]),
    );
    for (const path of untracked.split("\0")) {
      if (!allowed(path)) continue;
      const replacement = deleted.get(path);
      if (replacement) replacement.kind = "modified";
      else files.push({ before: path, path, kind: "added" });
    }
  }
  return { base, head, files };
}

// Only an authenticated owner can request these opaque handles. PR inventory
// is restricted to the bound project and immutable changeset. Working files
// still require a citation in the original diagram.
export async function gitLayers(
  scene: PublishedPlanScene,
  state: Tracking,
  exec: Run = command,
): Promise<GitLayers> {
  // A primary switch must not revive handles from an unavailable PR.
  // Local also depends on the primary head until the next successful refresh.
  const result: GitLayers = state.pull?.refreshError
    ? {
        pr: { ...empty(state.pull.refreshError), prNumber: state.pull.number },
        local: empty("Refresh the primary PR to compare Local."),
      }
    : await singleRange(scene, state, exec);
  if (state.secondary?.length) {
    result.additional = [];
    // Each PR has its own merge base and file handles, even for identical paths.
    for (const {
      pull,
      fingerprint,
      mappingResult,
      prReport,
    } of state.secondary) {
      if (pull.refreshError) {
        result.additional.push({
          ...empty(pull.refreshError),
          prNumber: pull.number,
        });
        continue;
      }
      const range = await singleRange(
        scene,
        {
          ...state,
          pull,
          mappingResult,
          prReport,
          fingerprints: { pr: fingerprint, local: undefined },
          local: { ...state.local, missing: true },
        },
        exec,
      );
      result.additional.push(range.pr);
    }
  }
  return result;
}
async function singleRange(
  scene: PublishedPlanScene,
  state: Tracking,
  exec: Run,
): Promise<GitLayers> {
  const root = scene.root;
  const prefix = await exec(root, "git", ["rev-parse", "--show-prefix"]);
  const entries = listItems(scene.plan);
  const owners = schemaItems(scene.plan);
  function match(
    layer: GitMark["layer"],
    range: { base: string; head: string; files: Change[]; truncated?: boolean },
    renames = new Map<string, string>(),
    edits: Changes = new Map(),
    inferred?: ReturnType<typeof implementationLinks>,
  ) {
    const { base, head, files } = range;
    const lookup = new Map<string, Change>();
    for (const f of files)
      if (f.path.startsWith(prefix) && f.before.startsWith(prefix)) {
        lookup.set(f.before, f);
        lookup.set(f.path, f);
      }
    const marks: GitMark[] = [],
      related: GitMark[] = [];
    const mapped =
      state.mappingResult?.fingerprint === state.fingerprints.pr &&
      state.mappingResult
        ? state.mappingResult
        : undefined;
    const legacy = state.prReport;
    const citations =
      legacy &&
      !legacy.stale &&
      legacy.head === head &&
      legacy.fingerprint === state.fingerprints.pr
        ? legacy.findings
            .filter((f) => f.status !== "unverified")
            .flatMap((f) =>
              f.evidence.flatMap((cite) => {
                const file = parseFileEvidence(cite);
                return file?.line
                  ? [
                      {
                        item: f.item,
                        path: file.path,
                        line: file.line,
                        uncertain: false,
                        impact: undefined,
                        purpose: undefined,
                      },
                    ]
                  : [];
              }),
            )
        : [];
    // Deduplication below keeps the mapped line for the same item and path.
    const extra =
      layer === "pr" ? [...(mapped?.links ?? []), ...citations] : [];
    const uncertain = new Set(
      extra.filter((l) => l.uncertain).map((l) => l.path),
    );
    for (const { item } of entries) {
      const seen = new Map<string, GitMark>();
      const relatedPaths = new Set<string>();
      // Resolve citations against the same project prefix and renames as Git.
      // The viewer sees original evidence indexes, not the repository root.
      const citationsByPath = new Map<string, number[]>();
      function resolveChange(path: string) {
        const key = prefix + path.replace(/^\.\//, "");
        return lookup.get(key) ?? lookup.get(renames.get(key) ?? "");
      }
      const refs: {
        path: string;
        line?: number;
        impact?: Impact;
        purpose?: FilePurpose;
        original?: boolean;
        verified?: boolean;
      }[] = [];
      for (const link of extra)
        if (
          !link.uncertain &&
          link.item === item.id &&
          allowed(link.path) &&
          link.line > 0 &&
          lookup.get(link.path)?.path === link.path &&
          link.path.startsWith(prefix)
        )
          refs.push({
            path: link.path.slice(prefix.length),
            line: link.line,
            impact: link.impact,
            purpose: link.purpose,
          });
      const owner = owners.get(item.id);
      function addDefinition(location: { path: string; line: number }) {
        const { path, line } = location;
        if (
          lookup.get(path)?.kind !== "added" ||
          !edits.get(path)?.added.has(line)
        )
          return;
        if (
          extra.some(
            (l) =>
              l.item === item.id &&
              l.path === path &&
              (l.uncertain ||
                l.impact === "related" ||
                (l.purpose && l.purpose !== "source")),
          )
        )
          return;
        refs.push({ path: path.slice(prefix.length), line, verified: true });
      }
      if (inferred && owner?.field && item.status === "proposed")
        for (const location of inferred.columns(owner.table, owner.field))
          addDefinition(location);
      for (const [i, citation] of item.evidence.entries()) {
        const ref = parseFileEvidence(citation);
        if (!ref) continue;
        refs.push({ ...ref, original: true });
        const change = resolveChange(ref.path);
        if (inferred && !owner && change?.kind === "deleted") {
          const target = inferred.replacement(change.path);
          if (target) addDefinition(target);
        }
        if (layer === "pr" && change)
          citationsByPath.set(change.path, [
            ...(citationsByPath.get(change.path) ?? []),
            i,
          ]);
      }
      for (const [index, file] of refs.entries()) {
        if (!file) continue;
        const change = resolveChange(file.path);
        if (!change) continue;
        if (layer === "pr" && file.impact === "related")
          relatedPaths.add(change.path);
        if (
          file.original &&
          relatedPaths.has(change.path) &&
          !owners.has(item.id)
        )
          continue;
        const purpose =
          layer === "pr"
            ? filePurpose(
                change.path,
                file.purpose ?? seen.get(change.path)?.purpose,
              )
            : undefined;
        const { impact, line } =
          layer === "pr" && !file.verified
            ? classify(
                edits.get(change.path),
                owners.get(item.id),
                change,
                file,
                purpose !== "source",
              )
            : { impact: "direct" as const, line: file.line };
        const prior = seen.get(change.path);
        if (prior && (prior.impact === "direct" || impact !== "direct"))
          continue;
        const fingerprint = hash(
          JSON.stringify([
            state.fingerprints[layer],
            base,
            head,
            change,
            item.id,
            index,
            file,
            purpose,
            impact,
            line,
          ]),
        );
        seen.set(change.path, {
          ...change,
          prNumber: layer === "pr" ? state.pull?.number : undefined,
          citationIndexes:
            layer === "pr"
              ? (citationsByPath.get(change.path) ?? [])
              : undefined,
          purpose,
          impact,
          item: item.id,
          layer,
          index,
          line,
          base,
          head,
          version: state.version,
          fingerprint,
        });
      }
      // In feature views prefer behavior to its supporting schema. Keep
      // mapper order within each group, and preserve Local selection.
      const ranked = [...seen.values()];
      if (layer === "pr" && !owners.has(item.id)) {
        const storage = (m: GitMark) =>
          Number(/(?:^|\/)migrations?\/|\.sql$/i.test(m.path));
        ranked.sort(
          (a, b) =>
            Number(a.kind === "deleted") - Number(b.kind === "deleted") ||
            storage(a) - storage(b),
        );
      }
      for (const mark of ranked)
        (mark.impact === "related" ? related : marks).push(mark);
    }
    const linked = new Set([...marks, ...related].map((m) => m.path));
    const other: ReviewFile[] = [];
    if (layer === "pr")
      for (const [index, f] of files.entries()) {
        if (
          linked.has(f.path) ||
          !f.path.startsWith(prefix) ||
          !f.before.startsWith(prefix)
        )
          continue;
        const purpose = filePurpose(f.path);
        const group =
          purpose !== "source"
            ? purpose
            : uncertain.has(f.path)
              ? "uncertain"
              : "unmapped";
        other.push({
          ...f,
          item: "@pr-file",
          prNumber: state.pull?.number,
          purpose,
          layer,
          version: state.version,
          base,
          head,
          index,
          group,
          fingerprint: hash(
            JSON.stringify([
              state.fingerprints.pr,
              "inventory",
              base,
              head,
              index,
              f,
            ]),
          ),
        });
      }
    return {
      marks,
      ...(layer === "pr" ? { other, related } : {}),
      total:
        layer === "pr"
          ? new Set([...linked, ...other.map((f) => f.path)]).size
          : files.length,
      base,
      head,
      error: range.truncated
        ? "Partial GitHub file list. Fetch both commits locally for full coverage."
        : undefined,
    };
  }
  const [pr, local] = await Promise.all([
    state.pull
      ? prChanges(root, state, exec).catch(() => undefined)
      : undefined,
    state.local.missing
      ? undefined
      : localChanges(root, state, exec).catch(() => undefined),
  ]);
  const renames = new Map(
    pr?.files
      .filter((f) => f.kind === "renamed")
      .map((f) => [f.before, f.path]),
  );
  // Only inspect locally available commits. When the range isn't available,
  // unclassified references remain accessible without a green highlight.
  const analysis =
    pr && !("truncated" in pr)
      ? await exec(root, "git", [
          "-c",
          "core.quotePath=false",
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--unified=12",
          pr.base,
          pr.head,
          "--",
        ])
          .then((diff) => ({
            edits: changedLines(diff),
            inferred: implementationLinks(diff, prefix, pr.files),
          }))
          .catch(() => undefined)
      : undefined;
  return {
    pr: {
      prNumber: state.pull?.number,
      ...(pr
        ? match("pr", pr, undefined, analysis?.edits, analysis?.inferred)
        : empty(
            state.pull
              ? "PR diff unavailable. Check GitHub access or fetch both commits."
              : undefined,
          )),
    },
    local: local
      ? match("local", local, renames)
      : empty(
          state.local.missing
            ? "No matching local branch."
            : "Local diff unavailable. Check the worktree and fetch the PR commit.",
        ),
  };
}

function text(data: Buffer) {
  if (data.length > limit || data.includes(0)) throw Error();
  return new TextDecoder("utf-8", { fatal: true }).decode(data);
}
async function blob(
  root: string,
  repo: string | undefined,
  revision: string,
  path: string,
  exec: Run,
) {
  oid.parse(revision);
  if (!allowed(path)) throw Error();
  const entry = await exec(root, "git", [
    "--literal-pathspecs",
    "ls-tree",
    "-z",
    revision,
    "--",
    path,
  ]).catch(() => undefined);
  if (entry !== undefined) {
    const row = entry.match(/^100(?:644|755) blob ([a-f0-9]{40,64})\t/);
    if (!row) throw Error();
    const data = await exec(root, "git", ["cat-file", "blob", row[1]!], true);
    if (data.includes("\ufffd")) throw Error();
    return text(Buffer.from(data));
  }
  if (!repo) throw Error();
  // The contents endpoint can follow symlinks. Require a regular blob
  // at the exact path and fetch it by immutable object ID instead.
  const git = "repos/" + repo + "/git/";
  const raw = await exec(root, "gh", [
    "api",
    git + "trees/" + revision + "?recursive=1",
    "--jq",
    ".tree[] | select(.path == " + JSON.stringify(path) + ")",
  ]);
  const entryInfo = z
    .object({
      path: z.literal(path),
      type: z.literal("blob"),
      mode: z.enum(["100644", "100755"]),
      sha: oid,
      size: z.number().max(limit),
    })
    .parse(JSON.parse(raw));
  const response = await exec(root, "gh", [
    "api",
    git + "blobs/" + entryInfo.sha,
  ]);
  const file = z
    .object({
      sha: z.literal(entryInfo.sha),
      encoding: z.literal("base64"),
      content: z.string(),
    })
    .parse(JSON.parse(response));
  return text(Buffer.from(file.content, "base64"));
}

async function working(cwd: string, path: string) {
  const target = resolve(cwd, path);
  if (
    !allowed(path) ||
    !target.startsWith(cwd + sep) ||
    (await realpath(target)) !== target
  )
    throw Error();
  const fd = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stats = await fd.stat();
    if (!stats.isFile() || stats.size > limit) throw Error();
    const data = Buffer.alloc(stats.size);
    if ((await fd.read(data)).bytesRead !== stats.size) throw Error();
    return text(data);
  } finally {
    await fd.close();
  }
}

export async function gitSource(
  scene: PublishedPlanScene,
  state: Tracking,
  request: z.infer<typeof gitFile>,
  exec: Run = command,
): Promise<GitSource> {
  const index = await gitLayers(scene, state, exec);
  const ranges =
    request.layer === "pr"
      ? [index.pr, ...(index.additional ?? [])]
      : [index.local];
  const choices = ranges.flatMap((range) =>
    request.layer === "pr" && request.item === "@pr-file"
      ? (range.other ?? [])
      : [...range.marks, ...(range.related ?? [])],
  );
  const mark = choices.find(
    (m) =>
      m.item === request.item &&
      m.index === request.index &&
      m.version === request.version &&
      m.fingerprint === request.fingerprint,
  );
  if (!mark) throw Error();
  const root = await exec(scene.root, "git", ["rev-parse", "--show-toplevel"]);
  const cwd =
    mark.layer === "local"
      ? await checkout(scene.root, state, exec)
      : undefined;
  // Never send an unpublished local revision to GitHub on a Git error.
  const remote = mark.layer === "pr" ? state.repo : undefined;
  const before =
    mark.kind === "added"
      ? ""
      : await blob(root, remote, mark.base, mark.before, exec);
  const content =
    mark.kind === "deleted"
      ? ""
      : cwd
        ? await working(cwd, mark.path)
        : await blob(root, remote, mark.head, mark.path, exec);
  return { path: mark.path, text: content, before, line: mark.line };
}
