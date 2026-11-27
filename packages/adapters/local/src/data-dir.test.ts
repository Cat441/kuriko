import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { localDataDir } from "./data-dir.ts";

test("the local cloud's data is kept outside the checkout, one folder per checkout", () => {
  const a = localDataDir("/work/kuriko");
  assert.ok(a.startsWith(join(homedir(), ".kuriko", "local-cloud", "kuriko-")), a);
  assert.ok(!a.startsWith("/work/kuriko"), "not inside the repository, which kuriko-web's dev server watches");
  assert.equal(localDataDir("/work/kuriko/"), a, "the same checkout, however it's written");
  assert.notEqual(localDataDir("/other/kuriko"), a, "another checkout of the same name gets its own");
});
