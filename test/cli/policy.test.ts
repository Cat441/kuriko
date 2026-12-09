// kuriko policy against a fake cloud: it sends the migrate job the file, and still works against an
// install whose image is from before the job took one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { installsRepo, answers, kuriko, show, type Run } from "./harness.ts";
import type { Rule } from "./scenario.ts";

const ran = (r: Run) => `exit ${r.code}\n${r.stdout}\n${r.stderr}\ncalls:\n${r.calls.map(show).join("\n")}`;
const project = "acme-kuriko";
const change = { kind: "role", op: "add", group: "admins@acme.com", to: "Admin" };
const plan = { hash: "h1", changes: [change], connectors: [], lastApply: null };

/** One run of the migrate job: matched on its arguments, then finished with these log lines. */
const job = (args: string, name: string, exit: number, lines: string[]): Rule[] => [
  { cmd: "gcloud", args: `^run jobs execute kuriko-migrate .*${args}`, stdout: JSON.stringify({ metadata: { name } }), times: 1 },
  { cmd: "gcloud", args: `^run jobs executions describe ${name} `, stdout: JSON.stringify({ status: { completionTime: "2026-12-01T12:00:00Z" } }) },
  { cmd: "gcloud", args: `^logging read .*${name}`, stdout: JSON.stringify([...lines, `Container called exit(${exit}).`].map((textPayload) => ({ textPayload }))) },
];
const result = (r: object) => `KURIKO_RESULT ${JSON.stringify(r)}`;
const base: Rule[] = [
  { cmd: "gcloud", args: "^auth (application-default )?print-access-token$", stdout: "ya29.fake\n" },
  { cmd: "gcloud", args: "^config get account", stdout: "ops@acme.com\n" },
  { cmd: "gcloud", args: `^run jobs describe kuriko-migrate `, stdout: "{}" },
];

async function policy(mode: "plan" | "apply", rules: Rule[]) {
  const { root } = installsRepo(answers());
  writeFileSync(join(root, "policy.yaml"), "# a note that stays on this machine\nroles:\n  admins@acme.com: Admin\n");
  const r = await kuriko(["policy", mode, "--project", project, "--file", "policy.yaml", "--yes"], { cwd: root, rules: [...base, ...rules] });
  assert.equal(r.code, 0, ran(r));
  assert.deepEqual(r.unanswered, [], ran(r));
  const sent = r.calls.filter((c) => c.args.slice(0, 3).join(" ") === "run jobs execute").map((c) => c.args.find((a) => a.startsWith("--args="))!.slice("--args=^;;^".length).split(";;"));
  return { r, sent };
}
const file = (b64: string) => JSON.parse(gunzipSync(Buffer.from(b64, "base64")).toString("utf8"));

test("plan and apply send the job the file, without its comments, and say who the install recorded", async () => {
  const { r, sent } = await policy("apply", [
    ...job("scripts/policy\\.ts;;plan;;", "p1", 0, [result(plan)]),
    ...job("scripts/policy\\.ts;;apply;;", "a1", 0, [result({ changes: [change], appliedBy: "ops@acme.com" })]),
  ]);
  assert.match(r.stdout, /1 change, recorded in the audit log as ops@acme\.com/);
  const [planned, applied] = sent;
  assert.deepEqual(planned!.slice(0, 2), ["scripts/policy.ts", "plan"]);
  assert.deepEqual(planned!.slice(3), ["--access-checked"]);
  assert.deepEqual(applied!.slice(3), ["h1", "--by=ops@acme.com", "--access-checked"]);
  assert.deepEqual(file(planned![2]!).roles, { "admins@acme.com": "Admin" });
  assert.doesNotMatch(JSON.stringify(file(planned![2]!)), /stays on this machine/);
});

test("an install from before the job took the file is asked the old way, with the same output", async () => {
  const missing = ["Error: Cannot find module '/app/apps/web/scripts/policy.ts'"];
  const { r, sent } = await policy("apply", [
    ...job("scripts/policy\\.ts;;plan;;", "p0", 1, missing),
    ...job("scripts/admin\\.ts;;policy-plan;;", "p1", 0, [result(plan)]),
    ...job("scripts/policy\\.ts;;apply;;", "a0", 1, missing),
    ...job("scripts/admin\\.ts;;policy-apply;;", "a1", 0, [result({ changes: [change] })]),
  ]);
  assert.match(r.stdout, /1 change, recorded in the audit log as ops@acme\.com/);
  assert.deepEqual(sent.map((a) => a[1]), ["plan", "policy-plan", "apply", "policy-apply"]);
  assert.deepEqual(sent[3]!.slice(3), ["ops@acme.com", "h1"]);
});
