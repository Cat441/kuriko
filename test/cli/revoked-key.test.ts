// Kuriko's promise about access keys: revoking one stops upgrades, never a running install. Here,
// the parts that can be shown without a cloud:
//
//   an upgrade with a revoked key is refused before anything changes;
//   everyday admin commands never ask Kuriko's registry anything;
//   in a running install only the usage report calls Kuriko, with its own ID, never the key.
//
// What this can't show is Google's side: that Cloud Run keeps starting instances and running the
// migrate job once the install's Artifact Registry can no longer reach the registry. That was checked
// by hand on Google Cloud (2026-11-27, docs/security/threat-model.md).
// The fake cloud answers no request to Kuriko's registry unless a rule says so, and writes it down.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderMain, renderTfvars } from "../../apps/cli/src/config.ts";
import { renderPolicyFile } from "../../apps/cli/src/policy.ts";
import { answers, installsRepo, kuriko, show, snapshot, type Run } from "./harness.ts";
import type { Rule } from "./scenario.ts";

const release = { upstream: "https://registry.kuriko.dev", owner: "usekuriko", username: "kuriko", tokenSecret: "kuriko-release-token", tokenVersion: "1" };
const a = answers();
const install = () =>
  installsRepo(a, {
    "main.tf": renderMain(a, "./.kuriko/module", `${a.project}-tfstate`, release, true),
    "terraform.tfvars": renderTfvars(a, "0.98.0", release),
    ".kuriko/module/main.tf": "# Kuriko's module, as 0.98.0 vendored it\n",
    "policy.yaml": renderPolicyFile(a),
  });
const signedIn: Rule[] = [
  { cmd: "git", args: "rev-parse --show-toplevel", exit: 128, stderr: "fatal: not a git repository" },
  { cmd: "gcloud", args: "^auth (application-default )?print-access-token$", stdout: "ya29.fake\n" },
];
const ran = (r: Run) => `exit ${r.code}\n${r.stdout}\n${r.stderr}\ncalls:\n${r.calls.map(show).join("\n")}`;
const toRegistry = (r: Run) => r.calls.map(show).filter((c) => /registry\.kuriko\.dev/.test(c));

test("an upgrade with a revoked key is refused, and neither the cloud nor the install changes", async () => {
  const { root, dir } = install();
  const before = snapshot(dir);
  const rules: Rule[] = [
    ...signedIn,
    { cmd: "gcloud", args: "^--version$", stdout: "Google Cloud SDK 550.0.0\n" },
    { cmd: "terraform", args: "^-version$", stdout: "Terraform v1.14.0\n" },
    { cmd: "terraform", args: "^-version -json$", stdout: JSON.stringify({ terraform_version: "1.14.0" }) },
    { cmd: "gcloud", args: "^projects describe acme-kuriko --format=json$", stdout: JSON.stringify({ projectNumber: "123456789", lifecycleState: "ACTIVE" }) },
    { cmd: "terraform", args: "^state list$", stdout: "module.kuriko.google_cloud_run_v2_service.web\n" },
    { cmd: "gcloud", args: "^secrets describe kuriko-release-token ", stdout: "{}" },
    { cmd: "gcloud", args: "^secrets versions list kuriko-release-token ", stdout: '[{"name":"v/1"}]' },
    { cmd: "gcloud", args: "^secrets versions access latest --secret=kuriko-release-token ", stdout: `kuriko_${"0".repeat(64)}` },
    // What Kuriko's registry says to a revoked key.
    // Where it hands out tokens: no header here, so the usual /token.
    { cmd: "fetch", args: "^GET https://registry\\.kuriko\\.dev/v2/$", status: 401 },
    { cmd: "fetch", args: "^GET https://registry\\.kuriko\\.dev/token\\?", status: 401, stdout: JSON.stringify({ errors: [{ code: "UNAUTHORIZED" }] }) },
  ];
  // No terminal here, so the question about a new key can't be asked and the run ends there.
  const r = await kuriko(["upgrade", "--dir", a.project], { cwd: root, rules });
  assert.equal(r.code, 1, ran(r));
  assert.match(r.stdout, /This install's access key no longer works: it has been revoked/);
  assert.deepEqual(r.unanswered, [], ran(r));
  const changing = r.calls.map(show).filter((c) => /^terraform (init|plan|apply|destroy|import|state (rm|mv|push))\b|^gcloud .*\b(create|delete|destroy|update|add|add-iam-policy-binding|execute|deploy|enable|disable)\b/.test(c));
  assert.deepEqual(changing, []);
  assert.deepEqual(snapshot(dir), before);
});

test("with a revoked key, kuriko policy plan works: it never asks Kuriko's registry anything", async () => {
  const { root } = install();
  const plan = { hash: "h", changes: [], connectors: [], lastApply: { at: "2026-11-01T00:00:00Z", appliedBy: "ops@acme.com" } };
  const rules: Rule[] = [
    ...signedIn,
    { cmd: "terraform", args: "^state list$", stdout: "module.kuriko.google_cloud_run_v2_job.migrate\n" },
    { cmd: "gcloud", args: "^run jobs execute kuriko-migrate .*scripts/policy\\.ts;;plan;;", stdout: JSON.stringify({ metadata: { name: "kuriko-migrate-p1" } }) },
    { cmd: "gcloud", args: "^run jobs executions describe kuriko-migrate-p1 ", stdout: JSON.stringify({ status: { completionTime: "2026-11-26T12:00:00Z", succeededCount: 1 } }) },
    { cmd: "gcloud", args: "^logging read ", stdout: JSON.stringify([{ textPayload: `KURIKO_RESULT ${JSON.stringify(plan)}` }, { textPayload: "Container called exit(0)." }]) },
  ];
  const r = await kuriko(["policy", "plan", "--dir", a.project], { cwd: root, rules });
  assert.equal(r.code, 0, ran(r));
  assert.match(r.stdout, /already matches policy\.yaml/);
  assert.deepEqual(r.unanswered, [], ran(r));
  assert.deepEqual(toRegistry(r), []);
});

test("with a revoked key, kuriko secret set works: it never asks Kuriko's registry anything", async () => {
  const { root } = install();
  const rules: Rule[] = [
    ...signedIn,
    { cmd: "terraform", args: "^state list$", stdout: "module.kuriko.google_cloud_run_v2_service.web\n" },
    { cmd: "gcloud", args: "^secrets describe hubspot-token ", exit: 1, stderr: "ERROR: NOT_FOUND: Secret not found" },
    { cmd: "gcloud", args: "^secrets create hubspot-token " },
  ];
  const r = await kuriko(["secret", "set", "hubspot-token", "--dir", a.project], { cwd: root, rules, stdin: "pat-123" });
  assert.equal(r.code, 0, ran(r));
  assert.deepEqual(r.unanswered, [], ran(r));
  assert.deepEqual(toRegistry(r), []);
});

/** The one thing in a running install that calls Kuriko: kuriko-web's usage report, and its settings. */
const MAY_REFER = [
  "apps/web/src/app/admin/usage-report/page.tsx", // shows admins the reports; sends nothing
  "apps/web/src/lib/env.ts",
  "apps/web/src/lib/usage-report-timer.ts",
  "apps/web/src/lib/usage-report.ts",
];

test("in a running install only the usage report refers to Kuriko, never the gateway, and nothing has the access key", () => {
  // The gateway (which also builds tools), kuriko-web and what they import. The report is sent
  // with its own ID, and a refusal changes nothing (test/integration/usage-report.test.ts). Anything
  // new that calls Kuriko must show the same before it's added to this list.
  const repo = fileURLToPath(new URL("../..", import.meta.url));
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(join(repo, dir), { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (!["node_modules", ".next", "dist", ".terraform"].includes(e.name)) walk(p);
      } else if (/\.(ts|tsx|js|mjs|json)$|Dockerfile/.test(e.name) && !e.name.endsWith(".test.ts")) {
        if (/registry\.kuriko|KURIKO_REGISTRY|KURIKO_REPORT|env\.usageReport|sendUsageReport|kuriko-release-token/.test(readFileSync(join(repo, p), "utf8"))) found.push(p);
      }
    }
  };
  for (const dir of ["apps/gateway", "apps/web/src", "apps/web/scripts", "packages"]) walk(dir);
  assert.deepEqual(found.sort(), MAY_REFER);
});
