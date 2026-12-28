import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Implementation } from "@modelcontextprotocol/sdk/types.js";
import { openInBrowser } from "./browser.ts";
import { createPublisher } from "./cloud/publisher.ts";
import { createMcpServer } from "./mcpServer.ts";
import type { Focus } from "./protocol.ts";
import { createStore, projectIdFor } from "./store.ts";

export type Session = {
  root: string;
  home: string;
  version: string;
  claudeSession?: string;
  updates?: import("./updates/protocol.ts").UpdateHandler;
};

export async function start(
  session: Session,
  agent: Implementation,
  focus?: Focus,
  endpoint?: import("node:http").Server,
) {
  const client = new Client(agent);
  const [input, output] = InMemoryTransport.createLinkedPair();
  let publisher: Awaited<ReturnType<typeof createPublisher>> | undefined;
  const server = createMcpServer({
    ...session,
    project: projectIdFor(session.root),
    store: createStore(session.home),
    publish: (scene) => publisher!.publish(scene),
    implementation: (...args) => publisher!.implementation(...args),
    readFocus: () => publisher!.readFocus(),
  });
  try {
    await server.connect(output);
    await client.connect(input);
    // Validate the new tool registry before opening a bridge or starting jobs.
    const { tools } = await client.listTools();
    for (const name of ["draw_plan", "update_plan", "get_plan"])
      if (!tools.some((tool) => tool.name === name))
        throw new Error("Incomplete mcdraw runtime");
    publisher = await createPublisher({
      home: session.home,
      updates: session.updates,
      version: session.version,
      openUrl: openInBrowser,
      focus,
      endpoint,
    });
    server.server.onclose = publisher.close;
    return {
      client,
      busy: publisher.busy,
      focus: publisher.focus,
      endpoint: publisher.endpoint,
      activate: publisher.activate,
    };
  } catch (error) {
    await client.close();
    throw error;
  }
}

export type Runtime = Awaited<ReturnType<typeof start>>;
