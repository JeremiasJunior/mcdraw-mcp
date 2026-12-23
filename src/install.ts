import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { access, copyFile, mkdir } from "node:fs/promises";
import { delimiter, join } from "node:path";

export type CommandResult = { code: number | null; output: string };

type RunCommand = (
  command: string,
  args: string[],
) => Promise<CommandResult>;

type InstallOptions = {
  repoRoot: string;
  home: string;
  codexHome: string;
  nodePath: string;
  run: RunCommand;
  log: (message: string) => void;
};

export const runCommand: RunCommand = (command, args) =>
  new Promise((resolveRun) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.on("error", (error) => resolveRun({ code: null, output: error.message }));
    child.on("close", (code) => resolveRun({ code, output }));
  });

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

export const findStableNodePath = (executablePath: string, searchPath: string) => {
  const running = realpathSync(executablePath);
  return (
    searchPath
      .split(delimiter)
      .filter((directory) => directory !== "")
      .map((directory) => join(directory, "node"))
      .find(
        (candidate) => existsSync(candidate) && realpathSync(candidate) === running,
      ) ?? executablePath
  );
};

export const install = async ({
  repoRoot,
  home,
  codexHome,
  nodePath,
  run,
  log,
}: InstallOptions) => {
  const built = await Promise.all(
    [
      join(repoRoot, "dist", "cli.js"),
      join(repoRoot, "dist", "runtime.mjs"),
      join(repoRoot, "skills", "mcdraw", "SKILL.md"),
    ].map(exists),
  );
  if (built.includes(false)) {
    throw new Error("Build first: npm run build");
  }
  const launch = [nodePath, join(repoRoot, "dist", "cli.js"), "mcp"];
  const skill = join(repoRoot, "skills", "mcdraw", "SKILL.md");
  const agents = [
    {
      name: "Claude Code",
      command: "claude",
      remove: ["mcp", "remove", "--scope", "user", "mcdraw"],
      add: ["mcp", "add", "--scope", "user", "mcdraw", "--", ...launch],
      skillDirectory: join(home, ".claude", "skills", "mcdraw"),
    },
    {
      name: "Codex",
      command: "codex",
      remove: ["mcp", "remove", "mcdraw"],
      add: ["mcp", "add", "mcdraw", "--", ...launch],
      skillDirectory: join(codexHome, "skills", "mcdraw"),
    },
  ];

  let installed = 0;
  for (const agent of agents) {
    if ((await run(agent.command, ["--version"])).code !== 0) {
      log(`${agent.name}: '${agent.command}' is not on PATH, skipped`);
      continue;
    }
    await mkdir(agent.skillDirectory, { recursive: true });
    await copyFile(skill, join(agent.skillDirectory, "SKILL.md"));
    await run(agent.command, agent.remove);
    const added = await run(agent.command, agent.add);
    if (added.code !== 0) {
      throw new Error(
        `${agent.name}: '${agent.command} ${agent.add.join(" ")}' failed:\n${added.output}`,
      );
    }
    log(
      `${agent.name}: registered the mcdraw MCP server and installed the skill in ${agent.skillDirectory}`,
    );
    installed += 1;
  }
  if (installed === 0) {
    throw new Error(
      "Neither claude nor codex is on PATH; install one of them and run again",
    );
  }
};
