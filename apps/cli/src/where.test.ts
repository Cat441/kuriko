import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeInstallsFolder } from "./init.ts";
import { installsRoot } from "./installs.ts";
import { suggestFolder } from "./where.ts";

test("the suggested folder: kuriko/ in the repo you're in (your Terraform repo), else kuriko-installs here", () => {
  assert.deepEqual(suggestFolder("/work/infra/envs", "/work/infra", "/src/kuriko"), { path: "/work/infra/kuriko", inRepo: true });
  assert.deepEqual(suggestFolder("/home/ana", null, "/src/kuriko"), { path: "/home/ana/kuriko-installs", inRepo: false });
  // Never inside the Kuriko checkout: next to it, as before.
  assert.deepEqual(suggestFolder("/src/kuriko/apps/cli", "/src/kuriko", "/src/kuriko"), { path: "/src/kuriko-installs", inRepo: false });
});

test("a kuriko/ folder inside a team's repo is found from anywhere in that folder, and nowhere else in the repo", async () => {
  const repo = mkdtempSync(join(tmpdir(), "infra-"));
  const dir = join(repo, "kuriko");
  assert.deepEqual(await makeInstallsFolder(dir), { isRepo: false });
  assert.equal(JSON.parse(readFileSync(join(dir, "kuriko-installs.json"), "utf8")).kuriko, "installs");
  mkdirSync(join(dir, "acme-kuriko"));
  const none = {};
  assert.equal(installsRoot(join(dir, "acme-kuriko"), none), dir);
  assert.notEqual(installsRoot(repo, none), dir); // (it may fall back to a kuriko-installs next to the checkout)
});
