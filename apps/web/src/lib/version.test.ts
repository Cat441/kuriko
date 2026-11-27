import { test } from "node:test";
import assert from "node:assert/strict";
import { describeVersion } from "./version.ts";

test("the install's version, in words an admin reads", () => {
  assert.deepEqual(describeVersion("0.12.0"), { version: "0.12.0", label: "0.12.0", kind: "release" });
  assert.deepEqual(describeVersion("0.12.0-canary.3"), { version: "0.12.0-canary.3", label: "0.12.0-canary.3 (a prerelease)", kind: "prerelease" });
  assert.equal(describeVersion("17d99fc").label, "A development build (commit 17d99fc)");
  assert.equal(describeVersion("17d99fc-dirty-m3x8k2").label, "A development build (commit 17d99fc, with uncommitted changes)");
  for (const missing of [undefined, null, "", "  "]) assert.equal(describeVersion(missing).kind, "unknown");
});
