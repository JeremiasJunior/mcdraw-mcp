// Shared by the hosted viewer and the loopback server. Only the public
// transcript's digest goes to Firestore. Keys never leave these processes.
const bytes = new TextEncoder();
const curve = { name: "ECDH", namedCurve: "P-256" };
function hex(value: ArrayBuffer) {
  return Array.from(new Uint8Array(value), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}
function unhex(value: string) {
  if (!/^(?:[0-9a-f]{2})+$/.test(value)) throw new Error("Invalid encoding");
  return Uint8Array.from(value.match(/../g)!, (pair) => parseInt(pair, 16));
}
export const nonce = () =>
  hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
// Reserve the first two slots for capability-aware bridges. Older running
// installations can occupy all four of the original slots during an upgrade.
export const bridgePorts = (emulated: boolean) =>
  [4876, 4877, 4871, 4873, 4874, 4875].map(
    (port) => port + (emulated ? 10000 : 0),
  );
export const sessionLifetime = 15 * 60_000;
export async function ephemeral() {
  const pair = await crypto.subtle.generateKey(curve, false, ["deriveBits"]);
  return {
    privateKey: pair.privateKey,
    publicKey: hex(await crypto.subtle.exportKey("raw", pair.publicKey)),
  };
}

export type Hello = { id: string; deviceId: string; publicKey: string };
export type Channel = Awaited<ReturnType<typeof channel>>;
export async function channel(
  privateKey: CryptoKey,
  role: "client" | "server",
  origin: string,
  port: number,
  owner: string,
  clientKey: string,
  hello: Hello,
) {
  const { id, deviceId, publicKey } = hello;
  if (
    typeof id !== "string" ||
    typeof deviceId !== "string" ||
    typeof publicKey !== "string" ||
    !/^[a-f0-9]{64}$/.test(id) ||
    !/^[\w-]{16,128}$/.test(deviceId) ||
    ![clientKey, publicKey].every((k) => /^04[a-f0-9]{128}$/.test(k))
  )
    throw new Error("Invalid challenge");
  const transcript = JSON.stringify([
    "mcdraw/v1",
    origin,
    port,
    owner,
    deviceId,
    id,
    clientKey,
    publicKey,
  ]);
  const salt = await crypto.subtle.digest("SHA-256", bytes.encode(transcript));
  const peer = await crypto.subtle.importKey(
    "raw",
    unhex(role === "server" ? clientKey : publicKey),
    curve,
    false,
    [],
  );
  const secret = await crypto.subtle.deriveBits(
    { name: "ECDH", public: peer },
    privateKey,
    256,
  );
  const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, [
    "deriveKey",
  ]);
  const params = (name: string) => ({
    name: "HKDF",
    hash: "SHA-256",
    salt,
    info: bytes.encode("mcdraw/v1/" + name),
  });
  const mac = await crypto.subtle.deriveKey(
    params("proof"),
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
  const cipher = await crypto.subtle.deriveKey(
    params("data"),
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  // Separate directions and bind every reply to its request nonce.
  const aad = (direction: string, request: string) =>
    bytes.encode(direction + "/" + request);
  return {
    id,
    digest: hex(salt),
    async proof() {
      return hex(await crypto.subtle.sign("HMAC", mac, bytes.encode(role)));
    },
    async verify(proof: string) {
      return (
        /^[0-9a-f]{64}$/.test(proof) &&
        crypto.subtle.verify(
          "HMAC",
          mac,
          unhex(proof),
          bytes.encode(role === "client" ? "server" : "client"),
        )
      );
    },
    async seal(request: string, data: unknown) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const encrypted = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: "AES-GCM", iv, additionalData: aad(role, request) },
          cipher,
          bytes.encode(JSON.stringify(data)),
        ),
      );
      let raw = "";
      for (let i = 0; i < encrypted.length; i += 8192)
        raw += String.fromCharCode(...encrypted.subarray(i, i + 8192));
      return { iv: hex(iv.buffer), payload: btoa(raw) };
    },
    async open(request: string, data: { iv: string; payload: string }) {
      if (!/^[0-9a-f]{24}$/.test(data.iv)) throw new Error("Invalid IV");
      const plaintext = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: unhex(data.iv),
          additionalData: aad(role === "client" ? "server" : "client", request),
        },
        cipher,
        Uint8Array.from(atob(data.payload), (c) => c.charCodeAt(0)),
      );
      return JSON.parse(new TextDecoder().decode(plaintext));
    },
  };
}
