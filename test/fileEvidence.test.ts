import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseFileEvidence } from "../src/fileEvidence.ts";

describe("file evidence", () => {
  it("splits a path and its line", () => {
    assert.deepEqual(parseFileEvidence("src/models/brand.ts:12"), {
      path: "src/models/brand.ts",
      line: 12,
    });
  });

  it("keeps a path without a line", () => {
    assert.deepEqual(parseFileEvidence("/etc/hosts"), { path: "/etc/hosts" });
  });

  it("is not a file for an http or https URL", () => {
    assert.equal(parseFileEvidence("https://github.com/a/b/pull/1"), undefined);
    assert.equal(parseFileEvidence("http://localhost:3000/a"), undefined);
  });
});
