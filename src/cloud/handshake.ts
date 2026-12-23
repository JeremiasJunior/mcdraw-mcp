import { z } from "zod";
import {
  DrawingUnavailable,
  RequestError,
  Revoked,
  type Credential,
  type Device,
} from "./firebase.ts";
import {
  channel,
  ephemeral,
  nonce,
  sessionLifetime,
  type Channel,
} from "./session.ts";

export class BridgeError extends Error {
  status: number;
  constructor(status: number) {
    super();
    this.status = status;
  }
}
export async function verified<T>(
  action: () => Promise<T>,
  denied = 403,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (
      error instanceof Revoked ||
      error instanceof DrawingUnavailable ||
      (error instanceof RequestError &&
        [403, 404, 409, 412].includes(error.status))
    )
      throw new BridgeError(denied);
    throw new BridgeError(503);
  }
}
type Binding = {
  key: Channel;
  owner: string;
  deviceId: string;
  port: number;
  expires: number;
};
const token = z.string().regex(/^[a-f0-9]{64}$/);
const start = z
  .object({ publicKey: z.string().regex(/^04[a-f0-9]{128}$/) })
  .strict();
const finish = z.object({ id: token, proof: token }).strict();
const message = z
  .object({ id: token, request: token, iv: z.string(), payload: z.string() })
  .strict();

export function sessions(
  origin: string,
  authorize: (c: Credential) => Promise<Device>,
  now = Date.now,
) {
  const pending = new Map<string, Binding>();
  const active = new Map<string, Binding & { seen: Set<string> }>();
  let starts: number[] = [];
  function prune() {
    for (const table of [pending, active])
      for (const [id, session] of table)
        if (session.expires <= now()) table.delete(id);
  }
  function matches(session: Binding, c: Credential, port: number) {
    return (
      session.port === port &&
      session.deviceId === c.id &&
      session.owner === c.owner &&
      session.expires > now()
    );
  }
  return {
    async begin(c: Credential, port: number, body: unknown) {
      const client = start.parse(body);
      prune();
      starts = starts.filter((time) => time > now() - 60_000);
      if (starts.length >= 60) throw new BridgeError(429);
      starts.push(now());
      const pair = await ephemeral();
      const hello = { id: nonce(), deviceId: c.id, publicKey: pair.publicKey };
      const key = await channel(
        pair.privateKey,
        "server",
        origin,
        port,
        c.owner,
        client.publicKey,
        hello,
      );
      const expires = now() + 60_000;
      await verified(
        async () => (await authorize(c)).createChallenge(key.id, key.digest),
        410,
      );
      pending.set(key.id, {
        key,
        owner: c.owner,
        deviceId: c.id,
        port,
        expires,
      });
      return {
        ...hello,
        implementation: true,
        automation: true,
        visualGit: true,
      };
    },
    async finish(c: Credential, port: number, body: unknown) {
      const { id, proof } = finish.parse(body);
      const session = pending.get(id);
      // Consume before awaiting anything, even for failed proofs.
      pending.delete(id);
      if (
        !session ||
        !matches(session, c, port) ||
        !(await session.key.verify(proof))
      )
        throw new BridgeError(403);
      await verified(async () =>
        (await authorize(c)).consumeChallenge(id, session.key.digest),
      );
      if (!matches(session, c, port)) throw new BridgeError(403);
      if (active.size >= 128) active.delete(active.keys().next().value!);
      active.set(id, {
        ...session,
        expires: now() + sessionLifetime,
        seen: new Set(),
      });
      return { proof: await session.key.proof() };
    },
    async request(
      c: Credential,
      port: number,
      body: unknown,
      respond: (data: unknown) => Promise<unknown>,
    ) {
      const envelope = message.parse(body);
      const { id, request } = envelope;
      const session = active.get(id);
      if (!session || !matches(session, c, port) || session.seen.size >= 2048) {
        active.delete(id);
        throw new BridgeError(401);
      }
      const data = await session.key.open(request, envelope);
      if (session.seen.has(request)) throw new BridgeError(403);
      session.seen.add(request);
      if (data.close === true) {
        active.delete(id);
        return {};
      }
      const result = await respond(data);
      if (active.get(id) !== session || !matches(session, c, port))
        throw new BridgeError(401);
      return session.key.seal(request, result);
    },
    clear() {
      pending.clear();
      active.clear();
    },
    prune,
    negotiating: () =>
      [...pending.values()].some((entry) => entry.expires > now()),
  };
}
