import { randomBytes } from "node:crypto";
import { placePlan } from "../plan/scene.ts";
import type { Focus, PublishedPlanScene } from "../protocol.ts";
import { bridgePorts } from "./session.ts";
import { createBridge } from "./bridge.ts";
import {
  firebase,
  keyring,
  DrawingUnavailable,
  Revoked,
  type Cloud,
  type Credential,
  type Vault,
} from "./firebase.ts";
import type { Mapper } from "./mapping.ts";
import { monitor } from "./monitor.ts";
import type { Agent } from "./agents.ts";
import {
  tracker,
  sameRepository,
  type Run,
  type TrackingInput,
} from "./tracking.ts";
import { outbox } from "./outbox.ts";
import { DrawingTooLarge, snapshot } from "./snapshot.ts";

type Options = {
  updates?: import("../updates/protocol.ts").UpdateHandler;
  version?: string;
  home: string;
  focus?: Focus;
  endpoint?: import("node:http").Server;
  openUrl: (url: string) => void;
  vault?: Vault;
  cloud?: Cloud;
  exec?: Run;
  agent?: Agent;
  mapper?: Mapper;
};
type Answer = { message: string } | string;
type Prepared = { scene: PublishedPlanScene; content: string };
type Pending = {
  previous: string | undefined;
  drawing: Prepared;
  expires: number;
  enrolled?: Promise<Credential>;
  answer: (value: Answer) => void;
};

export async function createPublisher({
  home,
  focus,
  endpoint,
  openUrl,
  updates,
  version,
  vault = keyring(home),
  cloud = firebase(),
  exec,
  agent,
  mapper,
}: Options) {
  const queue = outbox(home);
  const requests = new Map<string, Pending>();
  const url = (id: string) => cloud.origin + "/d/" + id;
  async function authorize(c: Credential) {
    const device = await cloud.authorize(c);
    if (
      device.credential.refresh !== c.refresh &&
      (await vault.read())?.id === c.id
    )
      await vault.save(device.credential);
    return device;
  }
  const inspect = tracker(home, exec);
  const bridge = createBridge(cloud.origin, pair, {
    initialFocus: focus,
    updates,
    version,
    endpoint,
    read: () => vault.read(),
    recover: queue.recover,
    inspect,
    exec,
    authorize,
  });
  const port = await bridge.listen(
    bridgePorts(cloud.origin.startsWith("http://127.0.0.1:")),
  );

  const worker = monitor({
    home,
    vault,
    authorize,
    recover: queue.recover,
    inspect,
    exec,
    agent,
  });
  const mappingWorker = monitor({
    home,
    vault,
    authorize,
    recover: queue.recover,
    inspect,
    exec,
    mapper,
    mappingOnly: true,
  });
  async function send({ scene, content }: Prepared, c: Credential) {
    const receipt = await queue.publish(
      c,
      () => authorize(c),
      scene.root,
      scene.key,
      { localTime: scene.updatedAt, content },
    );
    if (!receipt.review)
      void authorize(c)
        .then(async (device) =>
          inspect(
            device,
            receipt.id,
            scene,
            { action: "implementation" },
            await device.verifyOwnership(receipt.id),
          ),
        )
        .catch(() => {});
    bridge.published(scene);
    return receipt;
  }
  const failed = {
    message:
      "Saved locally. Could not sync with mcdraw. Check your connection and system keychain, then draw again.",
  };
  async function pair(step: "begin" | "finish", nonce: string, owner: string) {
    const request = requests.get(nonce);
    if (!request || request.expires < Date.now()) throw new Error();
    if (step === "begin") {
      request.enrolled ??= cloud.enroll(owner);
      const device = await request.enrolled;
      if (device.owner !== owner) throw new Error();
      return { deviceId: device.id };
    }
    requests.delete(nonce);
    try {
      const c = await request.enrolled;
      if (
        !c ||
        c.owner !== owner ||
        (await vault.read())?.id !== request.previous
      )
        throw new Error();
      const { credential } = await cloud.authorize(c);
      await vault.save(credential);
      try {
        const { id } = await send(request.drawing, credential);
        request.answer(url(id));
        return { id };
      } catch {
        // Pairing succeeded even when the first commit could not be confirmed.
        needsRetry = true;
        request.answer(failed);
        return { id: null };
      }
    } catch (e) {
      needsRetry = true;
      request.answer(failed);
      throw e;
    }
  }
  function connect(drawing: Prepared, previous?: string) {
    const nonce = randomBytes(32).toString("hex");
    const expires = Date.now() + 300000;
    return new Promise<Answer>((resolve) => {
      const timer = setTimeout(
        () =>
          resolve({
            message:
              "Saved locally. Complete GitHub sign-in and approve this computer in the mcdraw tab within five minutes to finish syncing.",
          }),
        20000,
      );
      requests.set(nonce, {
        previous,
        drawing,
        expires,
        answer(result) {
          clearTimeout(timer);
          resolve(result);
        },
      });
      openUrl(cloud.origin + "/connect#port=" + port + "&nonce=" + nonce);
    });
  }
  async function publish(scene: PublishedPlanScene): Promise<Answer> {
    try {
      // Pairing may outlive the MCP response. Report size errors before sign-in.
      const drawing = { scene, content: snapshot(await placePlan(scene)) };
      const c = await vault.read();
      if (!c) return connect(drawing);
      const receipt = await send(drawing, c).catch((error) => {
        if (error instanceof Revoked) return null;
        throw error;
      });
      if (!receipt) return connect(drawing, c.id);
      const { id, review } = receipt;
      openUrl(url(id) + "#mcp=" + port);
      if (review)
        return {
          message:
            "Saved a private draft. Review changes at " +
            url(id) +
            " before replacing the online version.",
        };
      return url(id);
    } catch (e) {
      if (e instanceof DrawingTooLarge)
        return { message: "Saved locally. " + e.message };
      if (e instanceof DrawingUnavailable)
        return {
          message:
            "Saved locally. The online diagram was deleted or is no longer accessible. Choose another plan name to save a new private copy.",
        };
      needsRetry = true;
      return failed;
    }
  }

  // Only retry this installation's explicitly queued snapshots. Never scan local plans.
  let running = false;
  let needsRetry = true;
  async function retry() {
    for (const [nonce, entry] of requests)
      if (entry.expires < Date.now()) requests.delete(nonce);
    if (running || !needsRetry) return;
    running = true;
    needsRetry = false;
    try {
      const c = await vault.read();
      if (!c) return;
      const names = await queue.pending(c);
      if (names.length) {
        const device = await authorize(c);
        for (const name of names)
          await queue.retry(device, name).catch((e) => {
            if (!(e instanceof DrawingUnavailable)) needsRetry = true;
          });
      }
    } catch (e) {
      needsRetry = !(e instanceof Revoked);
    } finally {
      running = false;
    }
  }
  void retry();
  const interval = setInterval(retry, 60000);
  interval.unref();
  return {
    publish,
    readFocus: bridge.readFocus,
    focus: bridge.focus,
    endpoint: bridge.endpoint,
    activate: bridge.activate,
    busy: () =>
      running ||
      requests.size > 0 ||
      bridge.busy() ||
      worker.busy() ||
      mappingWorker.busy(),
    async implementation(
      root: string,
      id: string,
      input: TrackingInput,
      read: "status" | "version" | "comparison" | "progress",
    ) {
      const c = await vault.read();
      const scene = c && (await queue.recover(c, id));
      if (!scene || !c || !(await sameRepository(root, scene.root)))
        throw new Error("Open this diagram from its connected repository.");
      const device = await authorize(c);
      if (read === "version") {
        const { content, ...info } = await device.revision(id, input.version);
        return {
          ...info,
          versions: Array.from(
            { length: Math.min(info.number, 50) },
            (_, i) => info.number - i,
          ),
        };
      }
      const state = await inspect(
        device,
        id,
        scene,
        input,
        await device.verifyOwnership(id),
      );
      if (!state) throw new Error("The diagram is not in a Git repository.");
      if (input.mapping)
        return { estimate: state.estimate, mappingJob: state.mappingJob };
      // Polling should not feed a whole report and worktree inventory into
      // the calling agent's context on every progress check.
      if (read === "progress" || input.control) {
        const { settings, scope, version, job, notice, error, prReport, pull } =
          state;
        return {
          mappingJob: state.mappingJob,
          settings,
          scope,
          version,
          job,
          notice,
          error,
          pr: pull?.number,
          prReport: prReport && {
            head: prReport.head,
            stale: prReport.stale,
            covered: prReport.covered,
            total: prReport.total,
            recorded: prReport.recorded,
          },
        };
      }
      const {
        mappingResult: _cache,
        secondary: _secondary,
        correction: _correction,
        linkAllToken: _linkAllToken,
        ...publicState
      } = state;
      if (read === "comparison") {
        const { content } = await device.revision(id, state.version);
        return { ...publicState, diagram: JSON.parse(content).plan };
      }
      return publicState;
    },
    close() {
      mappingWorker.close();
      worker.close();
      clearInterval(interval);
      for (const request of requests.values()) request.answer(failed);
      requests.clear();
      bridge.close();
    },
  };
}
