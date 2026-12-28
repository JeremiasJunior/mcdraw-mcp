import { updateCommand, type UpdateHandler } from "../updates/protocol.ts";
import { gitLayers, gitFile, gitSource } from "./visualGit.ts";
import { revisionFile } from "./review.ts";
import { trackSchema, type tracker, type Run } from "./tracking.ts";
import { BridgeError, sessions, verified } from "./handshake.ts";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type Server,
} from "node:http";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { parseFileEvidence } from "../fileEvidence.ts";
import { findItem, listItems } from "../plan/relevance.ts";
import type { Focus, PublishedPlanScene } from "../protocol.ts";
import type { Device, Credential } from "./firebase.ts";

const maxBytes = 1024 * 1024;
async function readCitation(root: string, citation: string) {
  const file = parseFileEvidence(citation);
  if (!file || isAbsolute(file.path)) throw new Error();
  const base = await realpath(root);
  const target = await realpath(resolve(base, file.path));
  const path = relative(base, target);
  if (!path || path === ".." || path.startsWith(".." + sep) || isAbsolute(path))
    throw new Error();
  const fd = await open(
    target,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const stats = await fd.stat();
    if (!stats.isFile() || stats.size > maxBytes) throw new Error();
    const data = Buffer.alloc(stats.size);
    const { bytesRead } = await fd.read(data);
    if (bytesRead !== stats.size || data.includes(0)) throw new Error();
    return { path, line: file.line, text: data.toString("utf8") };
  } finally {
    await fd.close();
  }
}

const operation = z.discriminatedUnion("action", [
  trackSchema.omit({ control: true }).strict(),
  gitFile,
  z
    .object({
      action: z.literal("prFile"),
      version: z.number().int().positive(),
      fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      item: z.string(),
      index: z.number().int().nonnegative(),
      finding: z.number().int().nonnegative(),
    })
    .strict(),
  z.object({
    action: z.literal("references"),
    includeFolder: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("file"),
    item: z.string(),
    index: z.number().int().nonnegative(),
  }),
  z.object({
    action: z.literal("focus"),
    view: z.string(),
    item: z.string().optional(),
  }),
]);
type Pair = (
  step: "begin" | "finish",
  nonce: string,
  owner: string,
) => Promise<unknown>;
const pairSchema = z.object({
  step: z.enum(["begin", "finish"]),
  nonce: z.string(),
  owner: z.string().regex(/^[\w-]{1,128}$/),
});
async function readBody(req: IncomingMessage) {
  let text = "";
  for await (const part of req) {
    text += String(part);
    if (text.length > 4096) throw new Error();
  }
  return text;
}

type Access = {
  updates?: UpdateHandler;
  version?: string;
  initialFocus?: Focus;
  endpoint?: Server;
  exec?: Run;
  inspect?: ReturnType<typeof tracker>;
  read: () => Promise<Credential | null>;
  recover: (
    device: Credential,
    id: string,
  ) => Promise<PublishedPlanScene | undefined>;
  authorize: (device: Credential) => Promise<Device>;
};
const drawingRequest = z.object({
  id: z.string().regex(/^[a-zA-Z0-9]{20}$/),
  operation,
});

export function createBridge(origin: string, pair: Pair, access: Access) {
  const startedAt = Date.now();
  const session = sessions(origin, access.authorize);
  const cleanup = setInterval(session.prune, 60_000).unref();
  let focus = access.initialFocus;
  let pending = 0;
  // Preserve arrival order across asynchronous credential and ownership checks.
  let sequence = 0;
  let lastFocus = 0;
  async function handle(req: IncomingMessage, port: number) {
    const order = ++sequence;
    const body = await readBody(req);
    if (req.url === "/pair" && port === sessionPort) {
      const { step, nonce, owner } = pairSchema.parse(JSON.parse(body));
      return pair(step, nonce, owner);
    }
    // Only a routing hint. The encrypted protocol still authorizes each read.
    if (req.url === "/session/capabilities")
      return { visualGit: true, startedAt };
    const credential = await access.read();
    if (!credential) throw new BridgeError(401);
    const data = JSON.parse(body);
    switch (req.url) {
      case "/session/start":
        return {
          ...(await session.begin(credential, port, data)),
          updates: true,
        };
      case "/session/finish":
        return session.finish(credential, port, data);
      case "/session/request":
        return session.request(credential, port, data, (value) =>
          respond(credential, value, order),
        );
      default:
        throw new BridgeError(403);
    }
  }
  async function respond(
    credential: Credential,
    value: unknown,
    order: number,
  ) {
    // Device settings have no drawing scope. A fresh grant is required on
    // every encrypted request, including reads with an existing session key.
    if (value && typeof value === "object" && "updates" in value) {
      const { updates } = z
        .object({ updates: updateCommand })
        .strict()
        .parse(value);
      await verified(() => access.authorize(credential));
      return access.updates
        ? access.updates(updates)
        : { development: true, installed: access.version };
    }
    const { id, operation: op } = drawingRequest.parse(value);
    const scene = await access.recover(credential, id);
    if (!scene) throw new BridgeError(409);
    // Selection updates are visible to the local agent, so they need the
    // same current installation grant and drawing ownership as file reads.
    const device = await verified(() => access.authorize(credential));
    const latest = await verified(() => device.verifyOwnership(id));
    if (op.action === "focus") {
      if (op.item && !findItem(scene.plan, op.item)) throw new Error();
      if (order > lastFocus) {
        lastFocus = order;
        focus = { sceneKey: scene.key, view: op.view, nodeId: op.item };
      }
      return {};
    }
    if (op.action === "prFile") {
      const state = await access.inspect?.(
        device,
        id,
        scene,
        { action: "implementation", version: op.version },
        latest,
      );
      const report = state?.prReport;
      const entry = report?.findings[op.finding];
      const cite = entry?.evidence[op.index];
      if (
        !state?.repo ||
        !report?.head ||
        report.fingerprint !== op.fingerprint ||
        !entry ||
        entry.item !== op.item ||
        !cite
      )
        throw new BridgeError(404);
      return revisionFile(scene.root, state.repo, report.head, cite).catch(
        () => {
          throw new BridgeError(404);
        },
      );
    }
    if (op.action === "gitFile") {
      if (op.version !== latest) throw new BridgeError(404);
      const state = await access.inspect?.(
        device,
        id,
        scene,
        { action: "implementation", version: latest },
        latest,
      );
      if (!state) throw new BridgeError(409);
      return gitSource(scene, state, op, access.exec).catch(() => {
        throw new BridgeError(404);
      });
    }
    if (op.action === "implementation") {
      if (!access.inspect) throw new BridgeError(409);
      if (op.linkAll && op.mapping) throw new BridgeError(403);
      return access
        .inspect(
          device,
          id,
          scene,
          op.mapping
            ? {
                action: "implementation",
                version: latest,
                mapping: op.mapping,
                refresh: op.mapping.kind !== "cancel",
              }
            : op,
          latest,
        )
        .then(async (state) => {
          if (!state) return null;
          const {
            repo,
            version,
            baseline,
            override,
            pull,
            local,
            checked,
            error,
            candidates,
          } = state;
          return {
            repo,
            version,
            baseline,
            override,
            pull,
            local,
            checked,
            error,
            candidates,
            linked: state.linked,
            stacks: state.stacks,
            correction: state.correction,
            linkAllToken: state.linkAllToken,
            discoveryError: state.discoveryError,
            mapping: {
              fingerprint: JSON.stringify([
                state.fingerprints.pr,
                ...(state.secondary ?? []).map((s) => s.fingerprint),
              ]),
              estimate: state.estimate,
              job: state.mappingJob,
              current:
                state.groupCurrent ??
                (!!state.mappingResult &&
                  state.mappingResult.fingerprint === state.fingerprints.pr),
              needsRoles:
                state.groupCurrent === undefined &&
                state.mappingResult?.links.some(
                  (link) => !link.impact || !link.purpose,
                ),
              provider: state.settings.agent,
            },
            git:
              version === latest
                ? await gitLayers(scene, state, access.exec)
                : undefined,
          };
        })
        .catch((error) => ({
          problem:
            error instanceof Error &&
            /^(Use a pull request|Cannot read this PR|Unknown baseline|Select a branch|No GitHub|Refresh GitHub|Estimate expired|No eligible changes|Too many changes|Diagram too large|Cancel the active analysis|PR no longer linked|Suggestion expired)/.test(
              error.message,
            )
              ? error.message
              : "Could not inspect this repository.",
        }));
    }
    if (op.action === "references") {
      const references = listItems(scene.plan).flatMap(({ item }) =>
        item.evidence.length ? [{ id: item.id, evidence: item.evidence }] : [],
      );
      // Only the authenticated owner on loopback sees the original citation root.
      return op.includeFolder ? { folder: scene.root, references } : references;
    }
    const citation = findItem(scene.plan, op.item)?.item.evidence[op.index];
    if (!citation) throw new Error();
    return readCitation(scene.root, citation).catch((err) => {
      if (err.code === "ENOENT") throw new BridgeError(404);
      throw err;
    });
  }
  const handleHttp: RequestListener = (req, res) => {
    const port = req.socket.localPort;
    res.setHeader("cache-control", "no-store");
    if (
      !port ||
      req.headers.host !== "127.0.0.1:" + port ||
      req.headers.origin !== origin
    ) {
      res.writeHead(403).end();
      return;
    }
    res.setHeader("access-control-allow-origin", origin);
    if (req.method === "OPTIONS") {
      res
        .writeHead(204, {
          "access-control-allow-methods": "POST",
          "access-control-allow-headers": "content-type",
          "access-control-allow-private-network": "true",
        })
        .end();
      return;
    }
    if (
      req.method !== "POST" ||
      req.headers["content-type"] !== "application/json"
    ) {
      res.writeHead(403).end();
      return;
    }
    pending++;
    handle(req, port)
      .then((result) => {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(result));
      })
      .catch((error) =>
        res.writeHead(error instanceof BridgeError ? error.status : 403).end(),
      )
      .finally(() => {
        pending--;
      });
  };
  const listener = () => createServer({ requestTimeout: 10000 }, handleHttp);
  const server = access.endpoint ?? listener();
  const shared = listener();
  let sessionPort = 0;
  let sharedPorts: number[] = [];
  let closed = false;
  let timer: NodeJS.Timeout | undefined;

  // Binding the loopback port elects one process. When it exits, an
  // existing session can take over without a daemon or a stale lockfile.
  function compete(ports: number[], index = 0) {
    if (closed) return;
    const failed = (error: NodeJS.ErrnoException) => {
      shared.removeListener("listening", ready);
      if (closed || error.code !== "EADDRINUSE") return;
      if (index + 1 < ports.length) return compete(ports, index + 1);
      timer = setTimeout(
        () => compete(ports),
        1500 + Math.random() * 1000,
      ).unref();
    };
    const ready = () => {
      shared.removeListener("error", failed);
      if (closed) shared.close();
      else shared.unref();
    };
    shared.once("error", failed);
    shared.once("listening", ready);
    shared.listen(ports[index]!, "127.0.0.1");
  }
  return {
    endpoint: server,
    // Keep the exclusive port in existing diagram tabs. Only hand off the
    // listener after validation. The new handler renegotiates browser keys.
    activate() {
      if (access.endpoint) {
        server.removeAllListeners("request").on("request", handleHttp);
        if (sharedPorts.length) compete(sharedPorts);
      }
    },
    async listen(ports: number[] = []) {
      if (!access.endpoint)
        await new Promise<void>((ok, fail) => {
          server.once("error", fail);
          server.listen(0, "127.0.0.1", () => {
            server.removeListener("error", fail);
            ok();
          });
        });
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("Local connection unavailable");
      sessionPort = address.port;
      server.unref();
      sharedPorts = ports;
      if (!access.endpoint && ports.length) compete(ports);
      return sessionPort;
    },
    published(scene: PublishedPlanScene) {
      lastFocus = ++sequence;
      focus = { sceneKey: scene.key, view: "overview" };
    },
    readFocus: async () => focus,
    focus: () => focus,
    busy: () => pending > 0 || session.negotiating(),
    close() {
      clearInterval(cleanup);
      session.clear();
      if (server.listeners("request").includes(handleHttp)) {
        server.close();
        server.closeAllConnections();
      }
      closed = true;
      clearTimeout(timer);
      shared.close();
      shared.closeAllConnections();
    },
  };
}
