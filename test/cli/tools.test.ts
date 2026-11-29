// kuriko tools remove: archived tools the operator picks are removed with their own Google sign-in (the
// gateway can't delete anything), cloud first, database last, and only after they've been shown and agreed to.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderMain, renderTfvars } from "../../apps/cli/src/config.ts";
import { renderPolicyFile } from "../../apps/cli/src/policy.ts";
import { answers, installsRepo, kuriko, show, type Run } from "./harness.ts";
import type { Rule } from "./scenario.ts";

const a = answers();
const release = { upstream: "https://registry.kuriko.dev", owner: "usekuriko", username: "kuriko", tokenSecret: "kuriko-release-token", tokenVersion: "1" };
const install = () =>
  installsRepo(a, {
    "main.tf": renderMain(a, "./.kuriko/module", `${a.project}-tfstate`, release, true),
    "terraform.tfvars": renderTfvars(a, "0.98.0", release),
    ".kuriko/module/main.tf": "# Kuriko's module, as 0.98.0 vendored it\n",
    "policy.yaml": renderPolicyFile(a),
  });
const ran = (r: Run) => `exit ${r.code}\n${r.stdout}\n${r.stderr}\ncalls:\n${r.calls.map(show).join("\n")}`;
const archived = [
  { id: "notes", name: "Notes", ownerEmail: "dan@acme.com", archivedBy: "tariq@acme.com", archivedAt: "2026-11-28T10:00:00Z", records: 3, deploys: 2, lastUsed: "2026-08-14", people30: 0, peakPeople30: 12, peakEnded: "2026-03-02" },
  { id: "old-crm", name: "Old CRM", ownerEmail: "maya@acme.com", archivedBy: "maya@acme.com", archivedAt: "2026-10-01T10:00:00Z", records: 40, deploys: 9, lastUsed: null, people30: 0, peakPeople30: 0, peakEnded: null },
];

/** The migrate job running one admin task and logging its result. */
const job = (name: string, task: string, result: unknown): Rule[] => [
  { cmd: "gcloud", args: `^run jobs execute kuriko-migrate .*;;${task}(;;|$)`, stdout: JSON.stringify({ metadata: { name } }), times: 1 },
  { cmd: "gcloud", args: `^run jobs executions describe ${name} `, stdout: JSON.stringify({ status: { completionTime: "2026-11-28T12:00:00Z", succeededCount: 1 } }) },
  { cmd: "gcloud", args: `^logging read .*${name}`, stdout: JSON.stringify([{ textPayload: `KURIKO_RESULT ${JSON.stringify(result)}` }, { textPayload: "Container called exit(0)." }]) },
];

const base: Rule[] = [
  { cmd: "git", args: "rev-parse --show-toplevel", exit: 128, stderr: "fatal: not a git repository" },
  { cmd: "gcloud", args: "^auth print-access-token$", stdout: "ya29.operator\n" },
  { cmd: "gcloud", args: "^config get account$", stdout: "ops@acme.com\n" },
  { cmd: "terraform", args: "^state list$", stdout: "module.kuriko.google_cloud_run_v2_job.migrate\n" },
];

const STORAGE = "https://storage\\.googleapis\\.com/storage/v1/b/acme-kuriko-kuriko-sources/o";
const REGISTRY = "https://artifactregistry\\.googleapis\\.com/v1/projects/acme-kuriko/locations/europe-west2/repositories/kuriko-tools";
const cloud: Rule[] = [
  { cmd: "fetch", args: "^DELETE https://run\\.googleapis\\.com/v2/projects/acme-kuriko/locations/europe-west2/services/tool-notes$", stdout: JSON.stringify({ name: "op-1", done: true }) },
  { cmd: "fetch", args: `^GET ${STORAGE}\\?prefix=sources%2Fnotes%2F`, stdout: JSON.stringify({ items: [{ name: "sources/notes/0123456789abcdef.tgz" }] }) },
  { cmd: "fetch", args: `^GET ${STORAGE}\\?prefix=kept%2Fnotes%2F`, stdout: JSON.stringify({ items: [{ name: "kept/notes/0123456789abcdef.tgz" }] }) },
  { cmd: "fetch", args: `^DELETE ${STORAGE}/(sources|kept)%2Fnotes%2F0123456789abcdef\\.tgz$`, stdout: "" },
  { cmd: "fetch", args: `^DELETE ${REGISTRY}/packages/notes$`, stdout: JSON.stringify({ name: "projects/acme-kuriko/locations/europe-west2/operations/op-2", done: true }) },
];

test("removes the archived tools named, from the cloud with the operator's sign-in, then from the database, and says so", async () => {
  const { root } = install();
  const rules = [...base, ...job("kuriko-migrate-a1", "tools-to-remove", archived), ...cloud, ...job("kuriko-migrate-a2", "tools-remove", { removed: ["notes"] })];
  const r = await kuriko(["tools", "remove", "notes", "--dir", a.project, "--yes"], { cwd: root, rules });
  assert.equal(r.code, 0, ran(r));
  assert.deepEqual(r.unanswered, [], ran(r));
  assert.match(r.stdout, /Notes.*\(notes, dan@acme\.com\): 3 records, 2 deploys; last used 14 Aug 2026; 0 people in the last 30 days, at most 12 people \(in the 30 days to 2 Mar 2026\); archived by tariq@acme\.com on 28 Nov 2026/);
  assert.doesNotMatch(r.stdout, /Old CRM/, "only the one named");
  assert.match(r.stdout, /Removed 1 tool \(recorded in the audit log as ops@acme\.com\): notes/);
  const calls = r.calls.map(show);
  const at = (re: RegExp) => calls.findIndex((c) => re.test(c));
  // Its service, both sources and its images, as the operator; the database only after all of them.
  for (const re of [/^fetch DELETE .*services\/tool-notes$/, /^fetch DELETE .*sources%2Fnotes%2F/, /^fetch DELETE .*kept%2Fnotes%2F/, /^fetch DELETE .*packages\/notes$/])
    assert.ok(at(re) >= 0 && at(re) < at(/;;tools-remove;;ops@acme\.com;;notes$/), `${re} before the database`);
  assert.ok(r.calls.filter((c) => c.cmd === "fetch").every((c) => /^(DELETE|GET) .*notes/.test(c.args.join(" "))), "nothing of old-crm's");
});

test("--yes never picks the tools: without ids it refuses before looking at anything", async () => {
  const { root } = install();
  const r = await kuriko(["tools", "remove", "--dir", a.project, "--yes"], { cwd: root, rules: base });
  assert.equal(r.code, 1, ran(r));
  assert.match(r.stdout + r.stderr, /Name the tools to remove/);
  assert.deepEqual(r.calls.filter((c) => c.cmd === "fetch" || c.cmd === "gcloud").map(show), []);
});

test("a tool that isn't archived is never removed, and nothing else is either", async () => {
  const { root } = install();
  const r = await kuriko(["tools", "remove", "notes", "deals", "--dir", a.project, "--yes"], { cwd: root, rules: [...base, ...job("kuriko-migrate-e1", "tools-to-remove", archived)] });
  assert.equal(r.code, 1, ran(r));
  assert.match(r.stdout + r.stderr, /Not archived, so not removed: deals/);
  assert.deepEqual(r.calls.filter((c) => c.cmd === "fetch" || /tools-remove;;/.test(c.args.join(" "))).map(show), []);
});

test("never removes without asking: with no terminal to pick or confirm at, nothing is removed", async () => {
  const { root } = install();
  for (const args of [[], ["notes"]]) {
    const r = await kuriko(["tools", "remove", ...args, "--dir", a.project], { cwd: root, rules: [...base, ...job("kuriko-migrate-b1", "tools-to-remove", archived)] });
    assert.equal(r.code, 1, ran(r));
    assert.match(r.stdout + r.stderr, /needs answers typed at a terminal/);
    assert.deepEqual(r.calls.filter((c) => c.cmd === "fetch" || /tools-remove;;/.test(c.args.join(" "))).map(show), []);
  }
});

test("a tool the cloud won't let go of stays archived, for the next run; the database is left alone", async () => {
  const { root } = install();
  const refused: Rule = { cmd: "fetch", args: "^DELETE https://run\\.googleapis\\.com/", status: 403, stdout: JSON.stringify({ error: { message: "Permission 'run.services.delete' denied" } }) };
  const r = await kuriko(["tools", "remove", "notes", "--dir", a.project, "--yes"], { cwd: root, rules: [...base, ...job("kuriko-migrate-c1", "tools-to-remove", archived), refused] });
  assert.equal(r.code, 0, ran(r));
  assert.match(r.stdout, /Couldn't remove notes from the cloud, so it stays archived \(run this again\): .*run\.services\.delete/);
  assert.deepEqual(r.calls.filter((c) => /tools-remove;;/.test(c.args.join(" "))).map(show), []);
});

test("nothing archived: nothing to do", async () => {
  const { root } = install();
  const r = await kuriko(["tools", "remove", "--dir", a.project], { cwd: root, rules: [...base, ...job("kuriko-migrate-d1", "tools-to-remove", [])] });
  assert.equal(r.code, 0, ran(r));
  assert.match(r.stdout, /No archived tools/);
});
