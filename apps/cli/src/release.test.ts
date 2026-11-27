import { test } from "node:test";
import assert from "node:assert/strict";
import { renderMain, renderTfvars, type Answers } from "./config.ts";
import { compareReleases, isRelease } from "./release.ts";

test("release versions compare as releases; commits aren't releases", () => {
  assert.ok(isRelease("0.1.0") && isRelease("1.2.3-rc.1"));
  assert.equal(isRelease("c944511"), false);
  assert.ok(compareReleases("0.1.0", "0.2.0") < 0);
  assert.ok(compareReleases("0.10.0", "0.9.9") > 0, "numeric, not alphabetical");
  assert.equal(compareReleases("1.0.0", "1.0.0"), 0);
  assert.ok(compareReleases("1.0.0-rc.1", "1.0.0") < 0, "a pre-release comes before its release");
});

const a: Answers = {
  project: "acme-kuriko",
  region: "europe-west2",
  domain: "acme.com",
  adminEmail: "ops@acme.com",
  adminsGroup: "kuriko-admins@acme.com",
  buildersGroup: "kuriko-builders@acme.com",
  dbInstanceName: "kuriko",
  idpClientId: "1-a.apps.googleusercontent.com",
  releaseUsername: "acme-bot",
};
const release = { upstream: "https://ghcr.io", owner: "usekuriko", username: "acme-bot", tokenSecret: "kuriko-release-token", tokenVersion: "3" };

test("a release install pulls images through its own registry, with the token by version only", () => {
  const main = renderMain(a, "./.kuriko/module", "acme-kuriko-tfstate", release);
  assert.match(main, /repo = "europe-west2-docker\.pkg\.dev\/acme-kuriko\/kuriko-releases\/usekuriko"/);
  assert.match(main, /source\s+= "\.\/\.kuriko\/module"/);
  assert.match(main, /release_registry = \{[\s\S]*username\s+= "acme-bot"[\s\S]*token_version\s+= var\.release_token_version/);
  assert.match(renderTfvars(a, "0.1.0", release), /release_token_version = "3"/);
  // Development installs are unchanged: their own registry, no release settings.
  const dev = renderMain(a, "../../kuriko/infra/terraform/gcp", "acme-kuriko-tfstate");
  assert.match(dev, /repo = "europe-west2-docker\.pkg\.dev\/acme-kuriko\/kuriko"/);
  assert.doesNotMatch(dev, /release_registry|release_token_version/);
  assert.doesNotMatch(renderTfvars(a, "c944511"), /release_token_version/);
});

test("a development build of a release install keeps its registry but runs images built from source", () => {
  const main = renderMain(a, "../../kuriko/infra/terraform/gcp", "acme-kuriko-tfstate", release, false);
  assert.match(main, /repo = "europe-west2-docker\.pkg\.dev\/acme-kuriko\/kuriko"/);
  assert.match(main, /release_registry = \{[\s\S]*token_version\s+= var\.release_token_version/);
});
