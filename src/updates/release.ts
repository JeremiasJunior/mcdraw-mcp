import { createHash, verify } from "node:crypto";
import { z } from "zod";

export const releaseKey = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAqjl5aXw2LCt0iBt94O6NTCBT5PCRDXHO9t11x2v2RQ8=
-----END PUBLIC KEY-----`;
const base = "https://github.com/JeremiasJunior/mcdraw-mcp/releases/";
export const manifestURL = base + "latest/download/mcdraw-release.json";
export const runtimeURL = (r: Release) =>
  base + "download/v" + r.version + "/runtime.mjs";
export const digest = (data: Buffer | string) =>
  createHash("sha256").update(data).digest("hex");
const version = z
  .string()
  .regex(/^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/);
export const release = z
  .object({
    version,
    api: z.number().int().positive(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
  })
  .strict();
export type Release = z.infer<typeof release>;
export function signedBytes(r: Omit<Release, "signature">) {
  return Buffer.from(
    JSON.stringify(["mcdraw-runtime-v1", r.version, r.api, r.sha256]),
  );
}
export function authenticate(value: unknown, key: string) {
  const r = release.parse(value);
  if (!verify(null, signedBytes(r), key, Buffer.from(r.signature, "base64")))
    throw Error("Invalid release signature");
  return r;
}
export function newer(a: string, b: string) {
  const left = version.parse(a).split(".").map(Number);
  const right = version.parse(b).split(".").map(Number);
  for (let i = 0; i < 3; i++)
    if (left[i] !== right[i]) return left[i]! > right[i]!;
  return false;
}

// The only redirect allowed is GitHub's own release asset storage.
export async function download(url: string, limit: number) {
  const signal = AbortSignal.timeout(15000);
  for (let hop = 0; hop < 4; hop++) {
    const res = await fetch(url, {
      redirect: "manual",
      signal,
      credentials: "omit",
      cache: "no-store",
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel();
      const next = new URL(res.headers.get("location") ?? "", url);
      if (
        ![
          "https://github.com",
          "https://release-assets.githubusercontent.com",
          "https://objects.githubusercontent.com",
        ].includes(next.origin) ||
        next.username ||
        next.password
      )
        throw Error("Unexpected release redirect");
      url = next.href;
      continue;
    }
    if (!res.ok || !res.body) throw Error("Release unavailable");
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return Buffer.concat(chunks);
        length += value.length;
        if (length > limit) throw Error("Release too large");
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  throw Error("Too many redirects");
}
