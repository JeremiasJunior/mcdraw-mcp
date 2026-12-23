import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, describe, it } from "node:test";
import {
  type CommandResult,
  findStableNodePath,
  install,
  runCommand,
} from "../src/install.ts";

const makeRepo = async (root: string, { built }: { built: boolean }) => {
  await mkdir(join(root, "skills", "mcdraw"), { recursive: true });
  await writeFile(join(root, "skills", "mcdraw", "SKILL.md"), "# mcdraw skill\n");
  if (built) {
    await mkdir(join(root, "dist"), { recursive: true });
    await writeFile(join(root, "dist", "cli.js"), "");
    await writeFile(join(root, "dist", "runtime.mjs"), "");
  }
};

const fakeRun = (available: string[], failing: string[] = []) => {
  const calls: string[] = [];
  const run = async (command: string, args: string[]): Promise<CommandResult> => {
    calls.push([command, ...args].join(" "));
    if (!available.includes(command)) {
      return { code: null, output: `spawn ${command} ENOENT` };
    }
    if (args[1] === "add" && failing.includes(command)) {
      return { code: 1, output: "config is read-only" };
    }
    return { code: 0, output: "" };
  };
  return { calls, run };
};

describe("install", async () => {
  const base = await mkdtemp(join(tmpdir(), "mcdraw-install-"));
  after(() => rm(base, { recursive: true, force: true }));
  let count = 0;
  const setup = async ({ built = true } = {}) => {
    count += 1;
    const root = join(base, `case-${count}`);
    const repoRoot = join(root, "repo");
    await makeRepo(repoRoot, { built });
    return {
      repoRoot,
      home: join(root, "home"),
      codexHome: join(root, "codex"),
      nodePath: "/usr/bin/node",
      log: () => {},
    };
  };

  it("registers the server with both agents and copies the skill to each", async () => {
    const options = await setup();
    const { calls, run } = fakeRun(["claude", "codex"]);
    const logs: string[] = [];
    await install({ ...options, run, log: (message) => logs.push(message) });
    const entry = join(options.repoRoot, "dist", "cli.js");
    assert.deepEqual(calls, [
      "claude --version",
      "claude mcp remove --scope user mcdraw",
      `claude mcp add --scope user mcdraw -- /usr/bin/node ${entry} mcp`,
      "codex --version",
      "codex mcp remove mcdraw",
      `codex mcp add mcdraw -- /usr/bin/node ${entry} mcp`,
    ]);
    assert.equal(
      await readFile(join(options.home, ".claude", "skills", "mcdraw", "SKILL.md"), "utf8"),
      "# mcdraw skill\n",
    );
    assert.equal(
      await readFile(join(options.codexHome, "skills", "mcdraw", "SKILL.md"), "utf8"),
      "# mcdraw skill\n",
    );
    assert.equal(logs.length, 2);
  });

  it("skips an agent that is not installed", async () => {
    const options = await setup();
    const { calls, run } = fakeRun(["codex"]);
    const logs: string[] = [];
    await install({ ...options, run, log: (message) => logs.push(message) });
    assert.deepEqual(calls.filter((call) => call.startsWith("claude")), ["claude --version"]);
    assert.equal(logs[0], "Claude Code: 'claude' is not on PATH, skipped");
    await assert.rejects(
      readFile(join(options.home, ".claude", "skills", "mcdraw", "SKILL.md")),
      { code: "ENOENT" },
    );
  });

  it("fails when neither agent is installed", async () => {
    const options = await setup();
    const { run } = fakeRun([]);
    await assert.rejects(install({ ...options, run }), {
      message: "Neither claude nor codex is on PATH; install one of them and run again",
    });
  });

  it("fails with the agent's output when registering fails", async () => {
    const options = await setup();
    const { run } = fakeRun(["claude"], ["claude"]);
    await assert.rejects(install({ ...options, run }), (error: unknown) =>
      error instanceof Error &&
      error.message.startsWith("Claude Code: 'claude mcp add") &&
      error.message.endsWith("failed:\nconfig is read-only"),
    );
  });

  it("creates CODEX_HOME before codex registers the server", async () => {
    const options = await setup();
    let isCodexHomeReady = false;
    const run = async (command: string, args: string[]): Promise<CommandResult> => {
      if (command === "codex" && args[1] === "add") {
        isCodexHomeReady = existsSync(options.codexHome);
      }
      return { code: command === "codex" ? 0 : null, output: "" };
    };
    await install({ ...options, run });
    assert.equal(isCodexHomeReady, true);
  });

  it("rejects an installation without a complete runtime", async () => {
    const options = await setup();
    await rm(join(options.repoRoot, "dist", "runtime.mjs"));
    const { calls, run } = fakeRun(["claude", "codex"]);
    await assert.rejects(install({ ...options, run }), { message: "Build first: npm run build" });
    assert.deepEqual(calls, []);
  });

  it("asks for a build before registering anything", async () => {
    const options = await setup({ built: false });
    const { calls, run } = fakeRun(["claude", "codex"]);
    await assert.rejects(install({ ...options, run }), { message: "Build first: npm run build" });
    assert.deepEqual(calls, []);
  });
});

describe("findStableNodePath", async () => {
  const base = await mkdtemp(join(tmpdir(), "mcdraw-node-"));
  after(() => rm(base, { recursive: true, force: true }));
  const versioned = join(base, "Cellar", "node", "24.8.0", "bin");
  const linked = join(base, "bin");
  const other = join(base, "other");
  await Promise.all(
    [versioned, linked, other].map((directory) => mkdir(directory, { recursive: true })),
  );
  const executable = join(versioned, "node");
  await writeFile(executable, "");
  await writeFile(join(other, "node"), "");
  await symlink(executable, join(linked, "node"));

  it("prefers the PATH entry that resolves to the running node", () => {
    assert.equal(
      findStableNodePath(executable, [other, linked].join(delimiter)),
      join(linked, "node"),
    );
  });

  it("falls back to the running node when no PATH entry resolves to it", () => {
    assert.equal(findStableNodePath(executable, other), executable);
    assert.equal(findStableNodePath(executable, ""), executable);
  });
});

describe("runCommand", () => {
  it("returns the exit code and the output", async () => {
    assert.deepEqual(await runCommand(process.execPath, ["-e", "console.log('hi')"]), {
      code: 0,
      output: "hi\n",
    });
  });

  it("returns no code when the command does not exist", async () => {
    const result = await runCommand("mcdraw-command-that-does-not-exist", []);
    assert.equal(result.code, null);
    assert.match(result.output, /ENOENT/);
  });
});
