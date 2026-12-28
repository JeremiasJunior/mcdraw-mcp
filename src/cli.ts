import { execFileSync } from "node:child_process";
import { manager } from "./updates/manager.ts";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { liveServer } from "./live.ts";
import { findStableNodePath, install, runCommand } from "./install.ts";

const usage = `Usage: node dist/cli.js <command>

  install  register the MCP server and the skill with Claude Code and Codex
  mcp      run the MCP server on stdio (started by the agent)`;

const fail = (message: string): never => {
  process.stderr.write(`${message}\n`);
  process.exit(1);
};

const home = process.env.MCDRAW_HOME ?? join(homedir(), ".mcdraw");
const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };
// A tagged detached installation is distinct from a development branch.
function releaseInstallation() {
  const dist = fileURLToPath(new URL(".", import.meta.url));
  try {
    const head = readFileSync(join(dist, "../.git/HEAD"), "utf8").trim();
    if (!/^[0-9a-f]{40,64}$/.test(head)) return;
    const tagged = execFileSync(
      "git",
      ["rev-parse", "--verify", "refs/tags/v" + version + "^{commit}"],
      {
        cwd: dist,
        env: { PATH: process.env.PATH },
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    if (head === tagged) return manager({ home, dist, version });
  } catch {
    /* Untagged and source-only installations update manually. */
  }
}
const runMcp = async () => {
  const server = liveServer(
    {
      root: process.cwd(),
      home,
      version,
      claudeSession: process.env.CLAUDE_CODE_SESSION_ID,
    },
    new URL("./runtime.mjs", import.meta.url),
    releaseInstallation(),
  );
  process.stdin.once("end", () => void server.close());
  await server.connect(new StdioServerTransport());
};

const runInstall = async () => {
  await install({
    repoRoot: fileURLToPath(new URL("../", import.meta.url)),
    home: homedir(),
    codexHome: process.env.CODEX_HOME ?? join(homedir(), ".codex"),
    nodePath: findStableNodePath(process.execPath, process.env.PATH ?? ""),
    run: runCommand,
    log: (message) => process.stdout.write(`${message}\n`),
  });
  process.stdout.write(
    "Done. Restart Claude Code or Codex, then ask it to draw your plan with mcdraw.\n",
  );
};

const commands: Record<string, () => Promise<void>> = {
  install: runInstall,
  mcp: runMcp,
};

const command = commands[process.argv[2] ?? ""];
if (!command) {
  fail(usage);
} else {
  command().catch((error: unknown) =>
    fail(error instanceof Error ? error.message : String(error)),
  );
}
