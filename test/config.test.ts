import assert from "node:assert/strict";
import { test } from "node:test";
import { firebase } from "../src/cloud/firebase.ts";

test("enrollment uses only the hosted public key and reuses it for refresh", async (t) => {
  const cloud = firebase();
  const requests: string[] = [];
  const id = "test-installation-123";
  const replies = [
    { projectId: "mcdraw-prod-149476", apiKey: "example/key" },
    { localId: id, refreshToken: "test-refresh" },
    { id_token: "test-id", user_id: id, refresh_token: "test-refresh" },
    { updateTime: "now", fields: { ownerId: { stringValue: "owner" } } },
  ];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, "error");
    if (!requests.length) {
      assert.equal(init.headers, undefined);
      assert.equal(init.body, undefined);
    }
    requests.push(url);
    return Response.json(replies.shift());
  });
  const device = await cloud.enroll("owner");
  await cloud.authorize(device);
  assert.deepEqual(requests, [
    cloud.origin + "/__/firebase/init.json",
    "https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=example%2Fkey",
    "https://securetoken.googleapis.com/v1/token?key=example%2Fkey",
    "https://firestore.googleapis.com/v1/projects/mcdraw-prod-149476/databases/(default)/documents/installations/" + id,
  ]);
});

test("wrong project stops enrollment and emulator never fetches live configuration", async (t) => {
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(url);
    return Response.json({ projectId: "other", apiKey: "example" });
  });
  await assert.rejects(firebase().enroll("owner"));
  await assert.rejects(firebase(true).enroll("owner"));
  assert.deepEqual(urls, [
    firebase().origin + "/__/firebase/init.json",
    "http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-key",
  ]);
});
