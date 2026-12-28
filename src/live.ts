import type { Candidate, Updates } from "./updates/manager.ts";
import { lstat } from "node:fs/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { instructions } from "./mcpServer.ts";
import type { Runtime, Session, start } from "./runtime.ts";

// Keep the agent's stdio transport for its entire lifetime. A replacement
// negotiates its own in-memory connection with the original client's identity.
export function liveServer(session: Session, file: URL, updates?: Updates) {
  const server = new Server(
    { name: "mcdraw", version: session.version },
    { capabilities: { tools: { listChanged: true } }, instructions },
  );
  let active: Runtime | undefined;
  let generation: string | undefined;
  let checking: Promise<void> | undefined;
  let calls = 0;
  let closed = false;
  let warned = false;
  let timer: NodeJS.Timeout | undefined;
  let heartbeat: NodeJS.Timeout | undefined;

  async function check() {
    if (closed || !server.getClientVersion() || calls || active?.busy()) return;
    let candidate: Candidate | undefined;
    try {
      candidate = await updates?.candidate();
    } catch (error) {
      if (active) throw error;
    }
    try {
      await load(candidate);
    } catch (error) {
      if (!candidate) throw error;
      await updates!.reject(candidate).catch(() => {});
      if (!active) {
        const fallback = await updates!.candidate().catch(() => undefined);
        if (fallback)
          await load(fallback).catch(() =>
            updates!.reject(fallback).catch(() => {}),
          );
      }
    } finally {
      if (!active && candidate && !closed) await load();
    }
  }
  async function load(candidate?: Candidate) {
    const agent = server.getClientVersion();
    if (closed || !agent || calls || active?.busy()) return;
    const source = candidate?.url ?? file;
    const stat = await lstat(source, { bigint: true });
    if (!stat.isFile()) throw new Error("Invalid runtime");
    const id = source.href + stat.ino + "-" + stat.mtimeNs;
    if (generation === id || closed) return;
    const url = new URL(source);
    url.searchParams.set("build", id);
    const module: { start: typeof start } = await import(url.href);
    const previous = active;
    if (closed || previous?.busy()) return;
    const focus = previous?.focus();
    const next = await module.start(
      {
        ...session,
        version: candidate?.version ?? session.version,
        updates: updates?.request,
      },
      agent,
      focus,
      previous?.endpoint,
    );
    try {
      if (
        typeof next.client.close !== "function" ||
        typeof next.client.callTool !== "function" ||
        typeof next.busy() !== "boolean" ||
        next.focus() !== focus ||
        (previous && next.endpoint !== previous.endpoint)
      )
        throw new Error("Incompatible runtime");
      const { tools } = await next.client.listTools();
      if (!tools.some((tool) => tool.name === "update_plan"))
        throw new Error("Missing update tool");
      const swap = () => {
        if (closed || calls || previous?.busy() || previous?.focus() !== focus)
          return false;
        next.activate();
        active = next;
        generation = id;
        return true;
      };
      if (candidate) {
        try {
          if (!(await updates!.activate(candidate, swap))) return;
        } catch (error) {
          // A settings write can fail after the new bridge took ownership.
          if (active !== next) throw error;
        }
      } else {
        if (!swap()) return;
        updates?.base();
      }
    } finally {
      if (active !== next) await next?.client?.close?.();
    }
    warned = false;
    if (previous) {
      await previous.client.close().catch(() => {});
      await server.sendToolListChanged().catch(() => {});
    }
  }

  function refresh() {
    checking ??= check()
      .catch(() => {
        // Keep the last healthy session. Do not log local paths or tool input.
        if (closed) return;
        if (!active) throw new Error("Build mcdraw before starting the MCP.");
        if (!warned)
          console.error(
            "mcdraw could not reload the installed build. Retrying automatically.",
          );
        warned = true;
      })
      .finally(() => {
        checking = undefined;
      });
    return checking;
  }

  async function run<T>(task: (runtime: Runtime) => Promise<T>) {
    await refresh();
    if (closed || !active) throw new Error("MCP unavailable");
    calls++;
    try {
      return await task(active);
    } finally {
      calls--;
    }
  }

  server.setRequestHandler(ListToolsRequestSchema, ({ params }) =>
    run(({ client }) => client.listTools(params)),
  );
  server.setRequestHandler(CallToolRequestSchema, ({ params }, { signal }) =>
    run(({ client }) => {
      signal.throwIfAborted();
      // The SDK may drop the outer reply on cancellation. Keep the runtime
      // pinned until the actual operation finishes, never replay a write.
      return client.callTool(params, undefined, { timeout: 600_000 });
    }),
  );
  server.oninitialized = () => {
    if (closed || timer) return;
    if (updates) {
      const checkRelease = () => void updates.check("timer");
      checkRelease();
      heartbeat = setInterval(checkRelease, 60000).unref();
    }
    const poll = () => void refresh().catch(() => {});
    timer = setInterval(poll, 15_000).unref();
    poll();
  };
  server.onclose = () => {
    closed = true;
    clearInterval(timer);
    clearInterval(heartbeat);
    updates?.close();
    void active?.client.close();
  };
  return server;
}
