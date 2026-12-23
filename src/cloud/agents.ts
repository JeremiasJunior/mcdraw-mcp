import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { z } from "zod";
import type { Preferences } from "./automation.ts";

// The provider sees only data prepared by the host. No shell, project MCP,
// checkout, or user-supplied CLI arguments are needed to classify a batch.
const answer = z
  .object({
    item: z.string(),
    status: z.enum([
      "implemented",
      "changed",
      "partial",
      "added",
      "unverified",
    ]),
    observed: z.string(),
    observedTarget: z.string().nullable(),
    evidence: z.array(z.string()),
  })
  .strict();
const response = z.object({ findings: z.array(answer) }).strict();
export type Agent = (
  agent: Preferences["agent"],
  prompt: string,
  signal: AbortSignal,
) => Promise<{
  findings: z.infer<typeof answer>[];
  tokens?: number;
}>;
export class AnalysisError extends Error {}
export function cliArgs(
  agent: Preferences["agent"],
  schema: string,
  output: string,
) {
  if (agent === "claude")
    return [
      "-p",
      "--safe-mode",
      "--strict-mcp-config",
      "--permission-mode",
      "dontAsk",
      "--tools",
      "",
      "--no-session-persistence",
      "--output-format",
      "json",
      "--json-schema",
      schema,
    ];
  return [
    "exec",
    "--ignore-user-config",
    "--ignore-rules",
    "--ephemeral",
    "--skip-git-repo-check",
    "--sandbox",
    "read-only",
    "--disable",
    "shell_tool",
    "--disable",
    "plugins",
    "-c",
    'web_search="disabled"',
    "-c",
    "mcp_servers={}",
    "--json",
    "--output-schema",
    "schema.json",
    "--output-last-message",
    output,
    "-",
  ];
}
const usage = z.object({
  input_tokens: z.number(),
  output_tokens: z.number(),
  cache_creation_input_tokens: z.number().optional(),
  cache_read_input_tokens: z.number().optional(),
});
export function decodeAgent(
  agent: Preferences["agent"],
  stdout: string,
  last?: string,
) {
  return decodeStructured(agent, stdout, last, response);
}
function decodeStructured<T extends z.ZodType>(
  agent: Preferences["agent"],
  stdout: string,
  last: string | undefined,
  format: T,
) {
  let result: unknown, metrics: unknown;
  if (agent === "claude") {
    const record = JSON.parse(stdout);
    if (record.is_error)
      throw new AnalysisError(
        "Claude Code could not complete the analysis. Check sign-in and usage limits.",
      );
    result = record.structured_output ?? JSON.parse(record.result);
    metrics = record.usage;
  } else {
    result = JSON.parse(last!);
    for (const line of stdout.trim().split("\n")) {
      if (!line.trim()) continue;
      const ev = JSON.parse(line);
      if (ev.type === "turn.completed") metrics = ev.usage;
    }
  }
  const u = usage.safeParse(metrics).data;
  return {
    ...(format.parse(result) as z.output<T> & object),
    usage: u,
    tokens: u
      ? u.input_tokens +
        u.output_tokens +
        (u.cache_creation_input_tokens ?? 0) +
        (u.cache_read_input_tokens ?? 0)
      : undefined,
  };
}

export const runAgent: Agent = (agent, prompt, signal) =>
  runStructured(agent, prompt, signal, response);
export async function runStructured<T extends z.ZodType>(
  agent: Preferences["agent"],
  prompt: string,
  signal: AbortSignal,
  format: T,
) {
  const cwd = await mkdtemp(join(tmpdir(), "mcdraw-analysis-"));
  const schema = JSON.stringify(z.toJSONSchema(format, { target: "draft-7" }));
  const output = join(cwd, "result.json");
  try {
    if (agent === "codex") await writeFile(join(cwd, "schema.json"), schema);
    signal.throwIfAborted();
    const stdout = await new Promise<string>((resolve, reject) => {
      const env = {
        ...process.env,
        PATH: [
          ...(process.env.PATH ?? "")
            .split(":")
            .filter(
              (dir) => dir.startsWith("/") && !dir.includes("/node_modules/"),
            ),
          join(homedir(), ".local/bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
        ]
          .filter(Boolean)
          .join(":"),
      };
      for (const key of Object.keys(env))
        if (
          /^(GIT_|GH_|GITHUB_|CLAUDECODE|CLAUDE_CODE_SESSION_ID|CODEX_THREAD_ID|NODE_OPTIONS|MCDRAW_)/.test(
            key,
          )
        )
          Reflect.deleteProperty(env, key);
      const child = spawn(agent, cliArgs(agent, schema, output), {
        cwd,
        env,
        stdio: ["pipe", "pipe", "ignore"],
        detached: true,
      });
      const abort = () => {
        if (child.pid)
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {}
      };
      const timer = setTimeout(abort, 300000);
      signal.addEventListener("abort", abort, { once: true });
      let text = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        text += chunk;
        if (text.length > 4_000_000) abort();
      });
      child.stdin.on("error", () => {});
      child.once("error", () =>
        reject(
          new AnalysisError(
            "Agent unavailable. Check the selected CLI installation.",
          ),
        ),
      );
      child.once("close", (code) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (code === 0) resolve(text);
        else
          reject(
            new AnalysisError(
              "Agent stopped. Check CLI version, sign-in and usage limits.",
            ),
          );
      });
      child.stdin.end(prompt);
    });
    signal.throwIfAborted();
    return decodeStructured(
      agent,
      stdout,
      agent === "codex" ? await readFile(output, "utf8") : undefined,
      format,
    );
  } catch (e) {
    if (e instanceof AnalysisError) throw e;
    throw new AnalysisError("The agent returned an invalid result. Try again.");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
