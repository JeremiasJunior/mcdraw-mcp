import { createHash } from "node:crypto";
import { z } from "zod";

export const credential = z.object({
  id: z.string().regex(/^[\w-]{16,128}$/),
  owner: z.string().min(1),
  refresh: z.string().min(1),
});
export type Credential = z.infer<typeof credential>;
export type Vault = {
  read: () => Promise<Credential | null>;
  save: (value: Credential) => Promise<void>;
};

export function keyring(home: string): Vault {
  async function entry() {
    const { AsyncEntry } = await import("@napi-rs/keyring");
    return new AsyncEntry("mcdraw", hash(home));
  }
  return {
    async read() {
      const saved = await (await entry()).getPassword();
      return saved ? credential.parse(JSON.parse(saved)) : null;
    },
    async save(value) {
      await (await entry()).setPassword(JSON.stringify(value));
    },
  };
}

export const hash = (text: string) =>
  createHash("sha256").update(text).digest("hex");
export class DrawingUnavailable extends Error {}
export class Revoked extends Error {
  constructor() {
    super("This installation was disconnected. Authorize it again on mcdraw.");
  }
}
export class RequestError extends Error {
  status: number;
  constructor(status: number) {
    super("Firebase request failed (" + status + ").");
    this.status = status;
  }
}

async function request(url: string, options: RequestInit) {
  const response = await fetch(url, {
    ...options,
    redirect: "error",
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new RequestError(response.status);
  return response.json() as Promise<unknown>;
}

const documentSchema = z.object({
  updateTime: z.string(),
  fields: z.record(
    z.string(),
    z.object({
      stringValue: z.string().optional(),
      integerValue: z.string().optional(),
      timestampValue: z.string().optional(),
    }),
  ),
});
const timestamp = (fieldPath: string) => ({
  fieldPath,
  setToServerValue: "REQUEST_TIME",
});
const field = (stringValue: string) => ({ stringValue });
export type Cloud = ReturnType<typeof firebase>;
export type Device = Awaited<ReturnType<Cloud["authorize"]>>;

// Only tests supply the emulator flag. No environment variable can redirect a
// production credential to another server.
export function firebase(emulated = false) {
  const project = emulated ? "demo-mcdraw" : "mcdraw-prod-149476";
  let webKey: string | undefined;
  async function authKey() {
    if (emulated) return "demo-key";
    if (!webKey) {
      // Only read public client configuration. Endpoints never come from it.
      const config = await request(`https://${project}.web.app/__/firebase/init.json`, {});
      webKey = z.object({
        projectId: z.literal(project),
        apiKey: z.string().min(1),
      }).parse(config).apiKey;
    }
    return encodeURIComponent(webKey);
  }
  const auth = emulated ? "http://127.0.0.1:9099/" : "https://";
  const db = emulated
    ? "http://127.0.0.1:8086"
    : "https://firestore.googleapis.com";
  const root = "projects/" + project + "/databases/(default)/documents";
  const base = db + "/v1/" + root;

  // Reuse short-lived tokens in memory. Always recheck the grant in Firestore.
  const tokenSchema = z.object({
    id_token: z.string(),
    user_id: z.string(),
    refresh_token: z.string(),
  });
  let cached: { token: z.infer<typeof tokenSchema>; until: number } | undefined;
  async function exchange(device: Credential) {
    if (
      cached &&
      cached.until > Date.now() &&
      cached.token.user_id === device.id &&
      cached.token.refresh_token === device.refresh
    )
      return cached.token;
    const result = await request(
      auth + "securetoken.googleapis.com/v1/token?key=" + (await authKey()),
      {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: device.refresh,
        }),
      },
    ).catch((e) => {
      if (e instanceof RequestError && e.status === 400) throw new Revoked();
      throw e;
    });
    const token = tokenSchema.parse(result);
    if (token.user_id !== device.id) throw new Revoked();
    cached = { token, until: Date.now() + 45 * 60 * 1000 };
    return token;
  }

  return {
    origin: emulated
      ? "http://127.0.0.1:5080"
      : "https://" + project + ".web.app",
    async enroll(owner: string) {
      const result = await request(
        auth + "identitytoolkit.googleapis.com/v1/accounts:signUp?key=" + (await authKey()),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ returnSecureToken: true }),
        },
      );
      const { localId, refreshToken } = z
        .object({ localId: z.string(), refreshToken: z.string() })
        .parse(result);
      return credential.parse({
        id: localId,
        owner,
        refresh: refreshToken,
      });
    },
    async authorize(device: Credential) {
      const token = await exchange(device);
      const headers = {
        authorization: "Bearer " + token.id_token,
        "content-type": "application/json",
      };
      const get = async (path: string) =>
        documentSchema.parse(await request(base + "/" + path, { headers }));
      const grant = await get("installations/" + device.id).catch((e) => {
        if (e instanceof RequestError && [403, 404].includes(e.status))
          throw new Revoked();
        throw e;
      });
      if (grant.fields.ownerId?.stringValue !== device.owner)
        throw new Revoked();
      const commit = (writes: unknown[]) =>
        request(base + ":commit", {
          method: "POST",
          headers,
          body: JSON.stringify({ writes }),
        });
      const challenge = (id: string) =>
        "installations/" + device.id + "/challenges/" + id;
      const pathFor = (id: string) => root + "/diagrams/" + id;
      const ownedDrawing = async (id: string, ownerOnly = false) => {
        const path =
          "diagrams/" +
          id +
          (ownerOnly
            ? "?mask.fieldPaths=ownerId&mask.fieldPaths=revision"
            : "");
        const doc = await get(path).catch((e) => {
          if (e instanceof RequestError && [403, 404].includes(e.status))
            throw new DrawingUnavailable();
          throw e;
        });
        if (doc.fields.ownerId?.stringValue !== device.owner)
          throw new DrawingUnavailable();
        return doc;
      };
      return {
        credential: { ...device, refresh: token.refresh_token },
        async createChallenge(id: string, digest: string) {
          await commit([
            {
              update: {
                name: root + "/" + challenge(id),
                fields: { digest: field(digest) },
              },
              updateTransforms: [timestamp("createdAt")],
              currentDocument: { exists: false },
            },
          ]);
        },
        async consumeChallenge(id: string, digest: string) {
          const path = challenge(id);
          const doc = await get(path);
          if (
            doc.fields.digest?.stringValue !== digest ||
            doc.fields.confirmation?.stringValue !== digest
          )
            throw new Revoked();
          await commit([
            {
              delete: root + "/" + path,
              currentDocument: { updateTime: doc.updateTime },
            },
          ]);
        },
        async create(id: string, content: string) {
          await commit([
            {
              update: {
                name: pathFor(id),
                fields: {
                  ownerId: field(device.owner),
                  visibility: field("private"),
                  version: { integerValue: "1" },
                  content: field(content),
                },
              },
              updateTransforms: [
                timestamp("createdAt"),
                timestamp("updatedAt"),
              ],
              currentDocument: { exists: false },
            },
            {
              update: {
                name: root + "/bindings/" + id,
                fields: { deviceId: field(device.id) },
              },
              currentDocument: { exists: false },
            },
          ]);
        },
        async verifyOwnership(id: string) {
          // Avoid downloading the entire diagram on each local file click.
          return Number(
            (await ownedDrawing(id, true)).fields.revision?.integerValue ?? 1,
          );
        },
        async revision(id: string, n?: number) {
          const latest = await ownedDrawing(id);
          const count = Number(latest.fields.revision?.integerValue ?? 1);
          if (n && n > count) throw new DrawingUnavailable();
          const record =
            n && n < count
              ? await get("diagrams/" + id + "/history/" + n)
              : latest;
          return {
            count,
            number: n ?? count,
            content: record.fields.content!.stringValue!,
            updatedAt: record.fields.updatedAt!.timestampValue!,
          };
        },
        async load(id: string) {
          const doc = await ownedDrawing(id);
          return {
            version: doc.updateTime,
            visibility: doc.fields.visibility?.stringValue,
            hash: hash(doc.fields.content?.stringValue ?? ""),
          };
        },
        async replace(id: string, content: string, version: string) {
          const old = await ownedDrawing(id);
          if (old.updateTime !== version) throw new RequestError(409);
          const {
            content: previous,
            ownerId,
            createdAt,
            updatedAt,
          } = old.fields;
          if (previous?.stringValue === content) return;
          const n = Number(old.fields.revision?.integerValue ?? 1);
          await commit([
            {
              update: {
                name: pathFor(id) + "/history/" + n,
                fields: { content: previous, ownerId, createdAt, updatedAt },
              },
              currentDocument: { exists: false },
            },
            {
              update: {
                name: pathFor(id),
                fields: {
                  content: field(content),
                  revision: { integerValue: String(n + 1) },
                },
              },
              updateMask: { fieldPaths: ["content", "revision"] },
              updateTransforms: [timestamp("updatedAt")],
              currentDocument: { updateTime: version },
            },
          ]);
        },
        async propose(id: string, content: string) {
          await commit([
            {
              update: {
                name: pathFor(id) + "/drafts/latest",
                fields: { content: field(content) },
              },
              updateTransforms: [timestamp("updatedAt")],
            },
          ]);
        },
      };
    },
  };
}
