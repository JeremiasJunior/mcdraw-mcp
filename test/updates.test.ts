import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import { manager } from "../src/updates/manager.ts";
import {
  authenticate,
  digest,
  manifestURL,
  newer,
  signedBytes,
} from "../src/updates/release.ts";
import { updateCommand } from "../src/updates/protocol.ts";

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "updates-"));
  t.after(() => rm(home, { force: true, recursive: true }));
  const keys = generateKeyPairSync("ed25519");
  const key = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
  let time = Date.now();
  let version = "1.10.0";
  let api = 1;
  let broken = false;
  let invalid = false;
  let offline = false;
  let pause: (() => Promise<void>) | undefined;
  const data = () => Buffer.from("example release " + version);
  const manifest = () => {
    const payload = { version, api, sha256: digest(data()) };
    return {
      ...payload,
      signature: sign(null, signedBytes(payload), keys.privateKey).toString(
        "base64",
      ),
    };
  };
  const urls: string[] = [];
  const get = async (url: string) => {
    urls.push(url);
    if (offline) throw Error();
    if (url === manifestURL)
      return Buffer.from(
        JSON.stringify({
          ...manifest(),
          ...(invalid ? { version: "9.9.9" } : {}),
        }),
      );
    assert.equal(
      url,
      "https://github.com/JeremiasJunior/mcdraw-mcp/releases/download/v" +
        version +
        "/runtime.mjs",
    );
    await pause?.();
    return broken ? Buffer.from("invalid") : data();
  };
  const make = (versionInstalled = "1.9.0") =>
    manager({
      home,
      dist: home,
      version: versionInstalled,
      get,
      key,
      clock: () => time,
    });
  const m = make();
  const status = () => m.request({ action: "status" });
  const installation = (await status()).installation;
  const send = async (
    action: "enable" | "notify" | "check" | "later" | "dismiss" | "install",
  ) =>
    action === "install" || action === "later" || action === "dismiss"
      ? m.request({ action, installation, ticket: (await status()).ticket! })
      : m.request({ action, installation });
  return {
    make,
    m,
    key,
    urls,
    status,
    send,
    manifest,
    advance: (hours: number) => {
      time += hours * 3600000;
    },
    fail: () => {
      offline = true;
    },
    corrupt: (flag: boolean) => {
      broken = flag;
    },
    tamper: (flag: boolean) => {
      invalid = flag;
    },
    set: (v: string, a = 1) => {
      version = v;
      api = a;
    },
    hold: (fn: () => Promise<void>) => {
      pause = fn;
    },
  };
}
test("opt in, hourly checks, staged update, other sessions and rollback", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.status()).mode, "ask");
  await Promise.all([f.m.check("timer"), f.make().check("timer")]);
  assert.equal(f.urls.length, 1);
  assert.equal((await f.status()).available, true);
  await f.send("enable");
  await f.m.check("timer");
  assert.equal(f.urls.length, 2);
  const c = (await f.m.candidate())!;
  assert.equal(c.version, "1.10.0");
  assert.equal(await f.m.activate(c, () => false), false);
  assert.equal((await f.status()).waiting, true);
  assert.equal(await f.m.activate(c, () => true), true);
  assert.equal((await f.status()).updated, true);
  await f.send("dismiss");
  const other = f.make();
  assert.equal((await other.request({ action: "status" })).mode, "auto");
  assert.equal((await other.candidate())?.version, "1.10.0");
  f.set("2.0.0");
  f.advance(1);
  await f.m.check("timer");
  const next = (await f.m.candidate())!;
  assert.equal(next.version, "2.0.0");
  await f.m.activate(next, () => true);
  await writeFile(next.url, "corrupt");
  assert.equal((await other.candidate())?.version, c.version);
  assert.equal((await f.status()).error, "install");
  f.fail();
  f.advance(1);
  await other.check("timer");
  assert.equal((await other.candidate())?.version, c.version);
  assert.equal((await f.status()).error, "check");
});
test("notify only, 24 hour deferral, explicit installation, stable versions only", async (t) => {
  const f = await fixture(t);
  await f.send("notify");
  await f.m.check("open");
  await f.send("later");
  f.advance(23);
  assert.ok((await f.status()).deferred);
  f.advance(1);
  assert.equal((await f.status()).deferred, false);
  assert.equal(f.urls.length, 1);
  assert.equal(await f.m.candidate(), undefined);
  await f.send("install");
  const candidate = (await f.m.candidate())!;
  assert.equal(candidate.version, "1.10.0");
  await f.m.reject(candidate);
  assert.equal(await f.m.candidate(), undefined);
  assert.equal((await f.status()).installed, "1.9.0");
  f.set("1.10.1-beta");
  await f.send("check");
  assert.equal((await f.status()).latest, "1.10.0");
  f.set("1.8.1");
  await f.send("check");
  assert.equal((await f.status()).latest, "1.10.0");
  f.set("2.0.0", 2);
  await f.send("check");
  assert.equal((await f.status()).manual, true);
  await f.send("install");
  assert.equal(await f.m.candidate(), undefined);
  assert.equal(newer("1.10.0", "1.9.9"), true);
});
test("reject invalid releases, wrong installation and browser-controlled input", async (t) => {
  const f = await fixture(t);
  assert.throws(() =>
    authenticate({ ...f.manifest(), url: "https://invalid.example" }, f.key),
  );
  assert.equal(
    updateCommand.safeParse({
      action: "enable",
      installation: (await f.status()).installation,
      version: "2.0.0",
    }).success,
    false,
  );
  await assert.rejects(
    f.m.request({ action: "enable", installation: "different" }),
    /installation/,
  );
  f.tamper(true);
  await f.send("check");
  assert.equal((await f.status()).latest, undefined);
  f.tamper(false);
  await f.send("check");
  f.corrupt(true);
  await f.send("install");
  assert.equal((await f.status()).error, "install");
  assert.equal(await f.m.candidate(), undefined);
  f.corrupt(false);
  await f.send("install");
  const candidate = (await f.m.candidate())!;
  await writeFile(candidate.url, "wrong bytes");
  assert.equal(await f.m.candidate(), undefined);
});
test("turning updates off while downloading prevents automatic activation", async (t) => {
  const f = await fixture(t);
  await f.send("check");
  let release!: () => void;
  const paused = new Promise<void>((r) => {
    release = r;
  });
  let entered!: () => void;
  const start = new Promise<void>((r) => {
    entered = r;
  });
  f.hold(async () => {
    entered();
    await paused;
  });
  await f.send("enable");
  await start;
  await f.send("notify");
  release();
  await f.m.check("timer");
  assert.equal(await f.m.candidate(), undefined);
  assert.equal((await f.status()).mode, "notify");
});

test("manual consent applies only to the displayed release", async (t) => {
  const f = await fixture(t);
  await f.send("notify");
  const { ticket, installation } = await f.send("check");
  f.set("1.11.0");
  await f.send("check");
  await f.m.request({ action: "install", ticket: ticket!, installation });
  assert.equal(f.urls.length, 2);
  assert.equal(await f.m.candidate(), undefined);
  await f.m.request({ action: "later", ticket: ticket!, installation });
  assert.equal((await f.status()).deferred, false);
  await f.send("install");
  assert.ok(await f.m.activate((await f.m.candidate())!, () => true));
  await f.m.request({ action: "dismiss", ticket: ticket!, installation });
  assert.equal((await f.status()).updated, true);
});

test("manual bootstrap supersedes a staged runtime", async (t) => {
  const f = await fixture(t);
  await f.send("check");
  await f.send("install");
  assert.ok((await f.status()).waiting);
  const upgraded = f.make("1.10.0");
  assert.equal((await upgraded.request({ action: "status" })).waiting, false);
  assert.equal(await upgraded.candidate(), undefined);
});
