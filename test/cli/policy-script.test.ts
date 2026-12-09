// The gcloud-only route a team copies (examples/terraform-only/policy.sh), against the fake cloud.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { policyTask } from "../../apps/web/src/lib/policy-task.ts";
import type { Call, Rule } from "./scenario.ts";

const SCRIPT = fileURLToPath(new URL("../../infra/terraform/gcp/examples/terraform-only/policy.sh", import.meta.url));
const FAKE = fileURLToPath(new URL("./fake-cloud.ts", import.meta.url));
const file = "roles:\n  admins@acme.com: Admin\n";

function script(args: string[], exit: number) {
  const dir = mkdtempSync(join(tmpdir(), "kuriko-policy-sh-"));
  writeFileSync(join(dir, "gcloud"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" gcloud "$@"\n`);
  chmodSync(join(dir, "gcloud"), 0o755);
  writeFileSync(join(dir, "policy.yaml"), file);
  writeFileSync(join(dir, "calls.jsonl"), "");
  const rules: Rule[] = [
    { cmd: "gcloud", args: "^run jobs execute kuriko-migrate ", stdout: "kuriko-migrate-x1\n" },
    { cmd: "gcloud", args: "^run jobs executions describe kuriko-migrate-x1 ", stdout: "2026-12-01T12:00:00Z\n" },
    { cmd: "gcloud", args: "^logging read ", stdout: `KURIKO_RESULT {}\n\nContainer called exit(${exit}).\n` },
  ];
  writeFileSync(join(dir, "scenario.json"), JSON.stringify(rules));
  const r = spawnSync("bash", [SCRIPT, ...args], { cwd: dir, encoding: "utf8", env: { PATH: `${dir}:/usr/bin:/bin`, FAKE_CLOUD_DIR: dir, PROJECT: "acme-1", REGION: "europe-west2" } });
  const calls = readFileSync(join(dir, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Call);
  const sent = calls[0]?.args.find((a) => a.startsWith("--args="))?.slice("--args=".length).split(",");
  return { ...r, sent };
}

test("it sends the job arguments the job reads, and prints its answer", () => {
  const plan = script(["plan"], 0);
  assert.equal(plan.status, 0, plan.stderr);
  assert.equal(plan.stdout, "KURIKO_RESULT {}\n");
  assert.equal(plan.sent![0], "scripts/policy.ts");
  assert.deepEqual(policyTask(plan.sent!.slice(1)), { mode: "plan", text: file, hash: undefined, by: undefined, accessChecked: false });
  const apply = script(["apply", "abc123", "policy.yaml"], 0);
  assert.equal(policyTask(apply.sent!.slice(1)).hash, "abc123");
});

test("a failed run, a missing file or a missing hash exits non-zero", () => {
  assert.equal(script(["plan"], 1).status, 1);
  const noFile = script(["plan", "nope.yaml"], 0);
  assert.notEqual(noFile.status, 0);
  assert.equal(noFile.sent, undefined, "nothing was started");
  assert.notEqual(script(["apply"], 0).status, 0);
});
