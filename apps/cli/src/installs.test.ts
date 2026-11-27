import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { installStatus, listInstallDirs, readConfig, shortPath } from "./installs.ts";

test("lists every install in the installs repo, ignoring other folders", () => {
  const root = mkdtempSync(join(tmpdir(), "kuriko-list-"));
  for (const [d, body] of [["b-install", 'module "kuriko" {}'], ["a-install", 'module "kuriko" {}'], ["not-one", "# nothing"]] as const) {
    mkdirSync(join(root, ".kuriko", d), { recursive: true });
    writeFileSync(join(root, ".kuriko", d, "main.tf"), body);
  }
  const elsewhere = mkdtempSync(join(tmpdir(), "empty-"));
  assert.deepEqual(listInstallDirs(elsewhere, join(root, ".kuriko")), [join(root, ".kuriko", "a-install"), join(root, ".kuriko", "b-install")]);
  assert.deepEqual(listInstallDirs(elsewhere, join(elsewhere, ".kuriko")), []);
});

test("reads project and region from the config", () => {
  const dir = mkdtempSync(join(tmpdir(), "kuriko-cfg-"));
  writeFileSync(join(dir, "main.tf"), 'locals {\n  repo = "x"\n}\nmodule "kuriko" {\n  project_id          = "acme-kuriko"\n  region     = "us-central1"\n}\n');
  assert.deepEqual(readConfig(dir), { project: "acme-kuriko", region: "us-central1" });
});

test("status from recorded resources", () => {
  const web = "module.kuriko.google_cloud_run_v2_service.web";
  const gw = "module.kuriko.google_cloud_run_v2_service.gateway";
  assert.equal(installStatus([web, gw, "module.kuriko.google_sql_database_instance.kuriko", ""]), "installed");
  assert.equal(installStatus(["module.kuriko.google_service_account.web", "module.kuriko.data.google_project.this"]), "partial");
  assert.equal(installStatus(["module.kuriko.data.google_project.this", ""]), "empty");
  assert.equal(installStatus([]), "empty");
});

test("recognises a deleted project in a state error", async () => {
  const { projectGone } = await import("./installs.ts");
  assert.ok(projectGone(`writing "gs://kuriko-4821-tfstate/kuriko/default.tflock" failed: googleapi: Error 404: The requested project was not found., notFound`));
  assert.equal(projectGone(`Error 403: does not have storage.objects.get access`), false);
});

test("paths are shown relative to here, or from home", () => {
  assert.equal(shortPath("/a/b/.kuriko/x", "/a/b"), ".kuriko/x");
  assert.equal(shortPath(join(homedir(), "code", "kuriko"), "/elsewhere"), "~/code/kuriko");
});
