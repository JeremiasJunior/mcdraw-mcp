import assert from "node:assert/strict";
import {
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { liveServer } from "../src/live.ts";
import { createStore } from "../src/store.ts";
import { sequenceView } from "./planFixture.ts";

// Bundle the real tools, replacing only the publisher. Changing a transitive
// dependency must affect the next update even though the agent never reconnects.
async function bundle(label: string) {
  const result = await build({
    entryPoints: [join(import.meta.dirname, "../src/runtime.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    packages: "external",
    plugins: [
      {
        name: "synthetic-publisher",
        setup(builder) {
          builder.onLoad({ filter: /cloud[/\\]publisher\.ts$/ }, () => ({
            contents: `
            import { existsSync, appendFileSync } from "node:fs";
            import { join } from "node:path";
            import { setTimeout as delay } from "node:timers/promises";
            export function createPublisher({home,focus}) {
              return {
                async publish(scene) {
                  appendFileSync(join(home,"writes"), "${label}\\n");
                  while (existsSync(join(home,"hold"))) await delay(5);
                  focus = {sceneKey:scene.key, view:"overview"};
                  return "${label}";
                },
                implementation: async () => ({}),
                activate() {},
                focus: () => focus,
                readFocus: async () => focus,
                busy() {
                  if ("${label}" === "invalid") throw new Error("incompatible");
                  return existsSync(join(home,"job"));
                },
                close() { appendFileSync(join(home,"closed"), "${label}\\n"); },
              };
            }`,
          }));
        },
      },
    ],
  });
  return result.outputFiles[0]!.contents;
}

test(
  "an open MCP adopts complete local builds without replaying work",
  { timeout: 20000 },
  async (t) => {
    const home = await mkdtemp(join(import.meta.dirname, ".live-"));
    const file = join(home, "runtime.mjs");
    const replace = async (data: string | Uint8Array) => {
      await writeFile(file + ".tmp", data);
      await rename(file + ".tmp", file);
    };
    t.mock.timers.enable({ apis: ["setInterval"] });
    const lines = (name: string) => readFile(join(home, name), "utf8");
    const client = new Client({ name: "codex", version: "1" });
    t.after(async () => {
      await client.close();
      await rm(home, { recursive: true, force: true });
    });
    const [v1, v2, v3] = await Promise.all(["one", "two", "three"].map(bundle));
    await replace(v1!);
    const changes: string[] = [];
    client.setNotificationHandler(ToolListChangedNotificationSchema, (msg) => {
      changes.push(msg.method);
    });
    const server = liveServer(
      { root: join(home, "project"), home, version: "1" },
      pathToFileURL(file),
    );
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    const initial = await client.listTools();
    const call = async (name: string, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as { text: string }[])[0]!.text;
      assert.ok(!result.isError, text);
      return text;
    };
    const draw = {
      name: "sample",
      title: "Reservation",
      views: [sequenceView],
      decisions: [],
    };
    await writeFile(join(home, "hold"), "");
    const writing = call("draw_plan", draw);
    for (let i = 0; i < 300 && !(await lines("writes").catch(() => "")); i++)
      await delay(10);
    assert.equal(await lines("writes"), "one\n");
    await replace(v2!);
    await client.listTools();
    assert.deepEqual(changes, []);
    await rm(join(home, "hold"));
    assert.match(await writing, /at one$/);

    const update = (title: string) =>
      call("update_plan", { name: draw.name, title });
    assert.match(await update("Second"), /at two$/);
    assert.equal(await lines("closed"), "one\n");
    assert.equal(changes.length, 1);
    assert.deepEqual(await client.listTools(), initial);
    const saved = await createStore(home).plans.load("project", "sample");
    assert.equal(saved?.origin?.agent, "codex");
    assert.equal(saved?.plan.title, "Second");

    await rm(file);
    assert.equal(JSON.parse(await call("get_focus")).plan.title, "Second");
    await replace("export async function start() { return {}; }");
    assert.deepEqual(await client.listTools(), initial);
    await replace(await bundle("invalid"));
    assert.deepEqual(await client.listTools(), initial);
    assert.equal(await lines("closed"), "one\ninvalid\n");
    await replace("broken build!");
    assert.match(await update("Third"), /at two$/);
    await rm(file);
    await writeFile(file + ".other", v3!);
    await symlink(file + ".other", file);
    assert.match(await update("Fourth"), /at two$/);
    await writeFile(join(home, "job"), "");
    await replace(v3!);
    await client.listTools();
    assert.equal(changes.length, 1);
    await rm(join(home, "job"));
    t.mock.timers.tick(15000);
    for (let i = 0; i < 300 && changes.length < 2; i++) await delay(10);
    assert.equal(
      changes.length,
      2,
      "idle reload should notify without another tool call",
    );
    const [focus, tools] = await Promise.all([
      call("get_focus"),
      client.listTools(),
    ]);
    assert.equal(JSON.parse(focus).plan.title, "Fourth");
    assert.equal(changes.length, 2);
    assert.deepEqual(tools, initial);
    assert.match(await update("Fifth"), /at three$/);
    assert.equal(await lines("writes"), "one\ntwo\ntwo\ntwo\nthree\n");
    await client.close();
    assert.equal(await lines("closed"), "one\ninvalid\ntwo\nthree\n");
  },
);

test("a signed update waits for work, activates a complete runtime and rejects a broken successor", async (t) => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const { manager } = await import("../src/updates/manager.ts");
  const { digest, signedBytes, manifestURL } =
    await import("../src/updates/release.ts");
  const home = await mkdtemp(join(import.meta.dirname, ".live-"));
  const file = join(home, "runtime.mjs");
  await writeFile(file, (await bundle("base"))!);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  let version = "1.1.0",
    bytes = Buffer.from((await bundle("new"))!);
  const updates = manager({
    home,
    dist: home,
    version: "1.0.0",
    key: publicKey.export({ type: "spki", format: "pem" }).toString(),
    get: async (url) => {
      const payload = { version, api: 1, sha256: digest(bytes) };
      return url === manifestURL
        ? Buffer.from(
            JSON.stringify({
              ...payload,
              signature: sign(null, signedBytes(payload), privateKey).toString(
                "base64",
              ),
            }),
          )
        : bytes;
    },
  });
  const status = () => updates.request({ action: "status" });
  const installation = (await status()).installation;
  const client = new Client({ name: "test", version: "1" });
  t.after(async () => {
    await client.close();
    await rm(home, { recursive: true, force: true });
  });
  const server = liveServer(
    { root: home, home, version: "1.0.0" },
    pathToFileURL(file),
    updates,
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  await client.listTools();
  await writeFile(join(home, "job"), "busy");
  await updates.request({ action: "enable", installation });
  await updates.check("timer");
  await client.listTools();
  assert.equal((await status()).installed, "1.0.0");
  await rm(join(home, "job"));
  await client.listTools();
  assert.equal((await status()).installed, "1.1.0");
  version = "1.2.0";
  bytes = Buffer.from("export async function start(){ throw Error('broken') }");
  await updates.request({ action: "check", installation });
  assert.ok(
    (await client.listTools()).tools.some((tool) => tool.name === "draw_plan"),
  );
  assert.equal((await status()).error, "install");
  assert.equal((await status()).installed, "1.1.0");
});
