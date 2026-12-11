// kuriko upgrade against a fake cloud: what it asks the cloud, what it refuses, and that a dry run or
// a refusal leaves the install exactly as it was. Runs the real CLI as a release (harness.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { usageReportId } from "../../apps/cli/src/release.ts";
import { renderMain, renderTfvars, type Answers } from "../../apps/cli/src/config.ts";
import { answers, installsRepo, kuriko, show, snapshot, type Run } from "./harness.ts";
import type { Call, Rule } from "./scenario.ts";

const OWNER_PASSWORD = "0123456789abcdef0123456789abcdef01234567";
const ACCESS_KEY = `kuriko_${"0".repeat(64)}`;
const release = { upstream: "https://registry.kuriko.dev", owner: "usekuriko", username: "kuriko", tokenSecret: "kuriko-release-token", tokenVersion: "1" };
type Change = { address: string; actions: string[] };
const UPDATES: Change[] = [
  { address: "module.kuriko.google_cloud_run_v2_service.gateway", actions: ["update"] },
  { address: "module.kuriko.google_cloud_run_v2_service.web", actions: ["update"] },
  { address: "module.kuriko.google_cloud_run_v2_job.migrate", actions: ["update"] },
];

/** An install on `installed`, made by kuriko install from release images. */
function install(installed: string, over: Partial<Answers> = {}) {
  const a = answers(over);
  return {
    a,
    ...installsRepo(a, {
      "main.tf": renderMain(a, "./.kuriko/module", `${a.project}-tfstate`, release, true),
      "terraform.tfvars": renderTfvars(a, installed, release),
      // A release install carries its own copy of the module; a dry run rewrites it, then puts it back.
      ".kuriko/module/main.tf": `# Kuriko's module, as ${installed} vendored it\n`,
      ".kuriko/module/modules/sql/main.tf": "# a nested file\n",
    }),
  };
}

/** The cloud as a healthy, fully installed release install sees it, planning `changes` for `version`. */
function cloud(opts: { version?: string; changes?: Change[]; project?: object } = {}): Rule[] {
  const v = opts.version ?? "0.99.0";
  const plan = { resource_changes: (opts.changes ?? UPDATES).map((c) => ({ address: c.address, change: { actions: c.actions } })) };
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [
    { cmd: "git", args: "rev-parse --show-toplevel", exit: 128, stderr: "fatal: not a git repository" },
    { cmd: "gcloud", args: "^--version$", stdout: "Google Cloud SDK 550.0.0\n" },
    { cmd: "terraform", args: "^-version$", stdout: "Terraform v1.14.0\n" },
    { cmd: "terraform", args: "^-version -json$", stdout: JSON.stringify({ terraform_version: "1.14.0" }) },
    { cmd: "gcloud", args: "^auth (application-default )?print-access-token$", stdout: "ya29.fake\n" },
    { cmd: "gcloud", args: "^projects describe acme-kuriko --format=json$", stdout: JSON.stringify(opts.project ?? { projectNumber: "123456789", lifecycleState: "ACTIVE" }) },
    { cmd: "terraform", args: "^state list$", stdout: "module.kuriko.google_cloud_run_v2_service.web\nmodule.kuriko.google_cloud_run_v2_service.gateway\n" },
    // Every secret an install has: there, with one enabled version.
    { cmd: "gcloud", args: "^secrets describe kuriko-[a-z-]+ --project=acme-kuriko --format=json$", stdout: "{}" },
    { cmd: "gcloud", args: "^secrets versions list kuriko-[a-z-]+ --project=acme-kuriko --filter=state:ENABLED --format=json$", stdout: '[{"name":"v/1"}]' },
    { cmd: "gcloud", args: "^secrets versions list kuriko-[a-z-]+ --project=acme-kuriko --filter=state:ENABLED --sort-by=~createTime( --limit=1)? --format=value\\(name\\)$", stdout: "projects/123456789/secrets/x/versions/1\n" },
    { cmd: "gcloud", args: "^secrets versions access latest --secret=kuriko-release-token --project=acme-kuriko$", stdout: ACCESS_KEY },
    { cmd: "gcloud", args: "^secrets versions access latest --secret=kuriko-database-url --project=acme-kuriko$", stdout: `postgres://kuriko:${OWNER_PASSWORD}@/kuriko?host=/cloudsql/acme-kuriko:europe-west2:kuriko` },
    // Kuriko's registry: the key works and this version is published.
    // Where it hands out tokens: no header here, so the usual /token.
    { cmd: "fetch", args: "^GET https://registry\\.kuriko\\.dev/v2/$", status: 401 },
    { cmd: "fetch", args: "^GET https://registry\\.kuriko\\.dev/token\\?", stdout: JSON.stringify({ token: "registry-token" }) },
    { cmd: "fetch", args: `^HEAD https://registry\\.kuriko\\.dev/v2/usekuriko/gateway/manifests/${esc(v)}$` },
    { cmd: "fetch", args: "^POST https://serviceusage\\.googleapis\\.com/v1beta1/projects/acme-kuriko/services/artifactregistry\\.googleapis\\.com:generateServiceIdentity$", stdout: "{}" },
    { cmd: "terraform", args: "^init -input=false$", stdout: "Terraform has been successfully initialized!\n" },
    { cmd: "terraform", args: "^plan -input=false -out=\\.kuriko-upgrade\\.plan$", writes: { ".kuriko-upgrade.plan": "a saved plan" } },
    { cmd: "terraform", args: "^show -json \\.kuriko-upgrade\\.plan$", stdout: JSON.stringify(plan) },
  ];
}

/**
 * Calls that change something in the cloud or in Terraform state. A dry run, or anything refused
 * before the admin says yes, must make none of them.
 */
const CHANGES_SOMETHING = [
  /^terraform (apply|destroy|import|state (rm|mv|push)|taint|untaint)\b/,
  /^gcloud .*\b(create|delete|destroy|update|add|add-iam-policy-binding|remove-iam-policy-binding|set-iam-policy|enable|disable|execute|deploy|link)\b/,
  /^docker (push|build|buildx)\b/,
  /^git (commit|push|add|rm)\b/,
];
/** The install's own answer (its migrate job's tool-addresses task) to which tool addresses tools hold. */
function addressesInUse(taken: string[]): Rule[] {
  return [
    { cmd: "gcloud", args: "^run jobs execute kuriko-migrate --project=acme-kuriko --region=europe-west2 --async --format=json --args=\\^;;\\^scripts/admin\\.ts;;tool-addresses$", stdout: JSON.stringify({ metadata: { name: "kuriko-migrate-abc12" } }) },
    { cmd: "gcloud", args: "^run jobs executions describe kuriko-migrate-abc12 ", stdout: JSON.stringify({ status: { completionTime: "2026-11-25T12:00:00Z", succeededCount: 1 } }) },
    { cmd: "gcloud", args: "^logging read ", stdout: JSON.stringify([{ textPayload: `KURIKO_RESULT ${JSON.stringify({ taken })}` }, { textPayload: "Container called exit(0)." }]) },
  ];
}

// Two exceptions, said out loud: Artifact Registry's service account is made (or found) during the
// checks, which is idempotent and grants nothing; and asking the install which tool addresses are in
// use runs its migrate job's tool-addresses task, which only reads.
const READ_ONLY_TASK = /^gcloud run jobs execute kuriko-migrate .*;;tool-addresses$/;
const ALLOWED_POST = /^fetch POST https:\/\/serviceusage\.googleapis\.com\/.*:generateServiceIdentity$/;
function changesMade(r: Run) {
  return r.calls.map(show).filter((c) => (CHANGES_SOMETHING.some((re) => re.test(c)) && !READ_ONLY_TASK.test(c)) || (/^fetch (POST|PUT|PATCH|DELETE) /.test(c) && !ALLOWED_POST.test(c)));
}

/** No secret value is ever in a program's arguments (where any process on the machine can read it). */
function secretsOnArgv(calls: Call[]) {
  return calls.filter((c) => c.cmd !== "fetch" && [OWNER_PASSWORD, ACCESS_KEY].some((s) => c.args.join(" ").includes(s))).map(show);
}

/**
 * The install folder, exactly as it was: saved plans included, since one can hold sensitive values
 * and the folder is committed whole.
 */
const config = (dir: string) => snapshot(dir);
const ran = (r: Run) => `exit ${r.code}\n${r.stdout}\n${r.stderr}\ncalls:\n${r.calls.map(show).join("\n")}`;

test("a dry run shows the version and every cloud change, changes nothing, and leaves the install as it was", async () => {
  const { a, root, dir } = install("0.98.0");
  const before = config(dir);
  const r = await kuriko(["upgrade", "--dir", a.project, "--dry-run"], { cwd: root, rules: cloud() });
  assert.equal(r.code, 0, ran(r));
  assert.deepEqual(r.unanswered, []);
  assert.match(r.stdout, /Version\s+0\.98\.0 → 0\.99\.0/);
  const literally = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const c of UPDATES) assert.match(r.stdout, new RegExp(`~ ${literally(c.address.replace("module.kuriko.", ""))}`));
  assert.match(r.stdout, /Dry run: nothing was changed\./);
  assert.deepEqual(changesMade(r), []);
  assert.deepEqual(secretsOnArgv(r.calls), []);
  assert.deepEqual(config(dir), before);
});

test("a plan that would delete or replace anything is refused, and nothing changes", async () => {
  const { a, root, dir } = install("0.98.0");
  const before = config(dir);
  const r = await kuriko(["upgrade", "--dir", a.project, "--dry-run"], {
    cwd: root,
    rules: cloud({ changes: [...UPDATES, { address: "module.kuriko.google_sql_database_instance.kuriko", actions: ["delete", "create"] }, { address: "module.kuriko.google_storage_bucket.sources", actions: ["delete"] }] }),
  });
  assert.equal(r.code, 1, ran(r));
  assert.match(r.stderr, /would delete or replace existing resources, which Kuriko never does on its own:\n\s+module\.kuriko\.google_sql_database_instance\.kuriko\n\s+module\.kuriko\.google_storage_bucket\.sources\nNothing was changed\./);
  assert.deepEqual(changesMade(r), []);
  assert.deepEqual(config(dir), before);
});

test("an install is never moved to an older version", async () => {
  const { a, root, dir } = install("1.2.0");
  const before = config(dir);
  const r = await kuriko(["upgrade", "--dir", a.project, "--dry-run"], { cwd: root, rules: cloud() });
  assert.equal(r.code, 1, ran(r));
  assert.match(r.stderr, /acme-kuriko is on 1\.2\.0, newer than this CLI \(0\.99\.0\)\. Update the CLI first: npm i -g kuriko/);
  assert.equal(r.calls.filter((c) => c.cmd === "terraform" && /^(init|plan)$/.test(c.args[0]!)).length, 0, "refused before any plan");
  assert.deepEqual(changesMade(r), []);
  assert.deepEqual(config(dir), before);
});

test("already on this version with nothing to change: says so, and leaves the install as it was", async () => {
  const { a, root, dir } = install("0.99.0", { toolAddressTags: Array.from({ length: 200 }, (_, i) => `t-${i.toString(16).padStart(8, "0")}`) });
  const before = config(dir);
  const rules: Rule[] = [...addressesInUse(["t-00000001"]), ...cloud({ changes: [] })];
  const r = await kuriko(["upgrade", "--dir", a.project, "--dry-run"], { cwd: root, rules });
  assert.equal(r.code, 0, ran(r));
  assert.match(r.stdout, /Already on 0\.99\.0\. Nothing to do\./);
  assert.deepEqual(changesMade(r), []);
  assert.deepEqual(config(dir), before);
});

test("a check that fails part way through leaves the install as it was", async () => {
  // An install from when images came from ghcr.io: its key has to be replaced, which needs a terminal.
  const { a, root, dir } = install("0.98.0", { releaseUsername: "acme-bot" });
  const before = config(dir);
  const r = await kuriko(["upgrade", "--dir", a.project, "--dry-run"], { cwd: root, rules: cloud() });
  assert.equal(r.code, 1, ran(r));
  assert.match(r.stderr, /This needs answers typed at a terminal/);
  assert.deepEqual(changesMade(r), []);
  assert.deepEqual(config(dir), before);
});

test("a project that's gone (or this account can't see) is refused before anything else", async () => {
  const { a, root, dir } = install("0.98.0");
  const before = config(dir);
  const r = await kuriko(["upgrade", "--dir", a.project, "--dry-run"], { cwd: root, rules: cloud({ project: { projectNumber: "123456789", lifecycleState: "DELETE_REQUESTED" } }) });
  assert.equal(r.code, 1, ran(r));
  assert.match(r.stderr, /Project acme-kuriko isn't available \(deleted, or your account can't see it\)\./);
  assert.equal(r.calls.some((c) => c.cmd === "terraform" && c.args[0] === "plan"), false);
  assert.deepEqual(config(dir), before);
});

test("a version Kuriko hasn't published yet is refused before any plan", async () => {
  const { a, root, dir } = install("0.98.0");
  const before = config(dir);
  const rules = cloud().filter((r) => !r.args.includes("manifests"));
  rules.unshift({ cmd: "fetch", args: "^HEAD https://registry\\.kuriko\\.dev/v2/usekuriko/gateway/manifests/", status: 404 });
  const r = await kuriko(["upgrade", "--dir", a.project, "--dry-run"], { cwd: root, rules });
  assert.equal(r.code, 1, ran(r));
  assert.match(r.stderr, /Kuriko 0\.99\.0 isn't published on registry\.kuriko\.dev yet/);
  assert.equal(r.calls.some((c) => c.cmd === "terraform" && c.args[0] === "plan"), false);
  assert.deepEqual(config(dir), before);
});

test("on this version already, but the cloud has drifted: the changes are shown, never \"nothing to do\"", async () => {
  const { a, root, dir } = install("0.99.0", { toolAddressTags: Array.from({ length: 200 }, (_, i) => `t-${i.toString(16).padStart(8, "0")}`) });
  const before = config(dir);
  const r = await kuriko(["upgrade", "--dir", a.project, "--dry-run"], { cwd: root, rules: [...addressesInUse([]), ...cloud()] });
  assert.equal(r.code, 0, ran(r));
  assert.doesNotMatch(r.stdout, /Already on/);
  assert.match(r.stdout, /Version\s+0\.99\.0\n/);
  assert.match(r.stdout, /~ google_cloud_run_v2_service\.gateway/);
  assert.deepEqual(changesMade(r), []);
  assert.deepEqual(config(dir), before);
});

test("from a development build to a release: allowed, with a warning that it's a switch", async () => {
  const { a, root, dir } = install("17d99fc");
  const before = config(dir);
  const r = await kuriko(["upgrade", "--dir", a.project, "--dry-run"], { cwd: root, rules: cloud() });
  assert.equal(r.code, 0, ran(r));
  assert.match(r.stdout, /Version\s+17d99fc → 0\.99\.0/);
  assert.match(r.stdout, /Moves from a development build to release 0\.99\.0\./);
  assert.deepEqual(config(dir), before);
});

test("the one removal an upgrade may make: a retired grant, taken away on its own, never replaced", async () => {
  const retired = "module.kuriko.google_project_iam_member.gateway_run";
  const { a, root } = install("0.98.0");
  const removed = await kuriko(["upgrade", "--dir", a.project, "--dry-run"], { cwd: root, rules: cloud({ changes: [...UPDATES, { address: retired, actions: ["delete"] }] }) });
  assert.equal(removed.code, 0, ran(removed));
  assert.match(removed.stdout, /- google_project_iam_member\.gateway_run {2}\(Cloud Run on the whole project; gateway_tool_runner grants only what running tools needs\)/);
  const replaced = await kuriko(["upgrade", "--dir", a.project, "--dry-run"], { cwd: root, rules: cloud({ changes: [{ address: retired, actions: ["delete", "create"] }] }) });
  assert.equal(replaced.code, 1, ran(replaced));
  assert.match(replaced.stderr, /would delete or replace existing resources[^]*google_project_iam_member\.gateway_run/);
});

test("a plan that fails says Terraform's reason, not something about cleaning up, and leaves nothing behind", async () => {
  const { a, root, dir } = install("0.98.0");
  const before = config(dir);
  const rules = [{ cmd: "terraform", args: "^plan -input=false -out=\\.kuriko-upgrade\\.plan$", exit: 1, stderr: "Error: Invalid provider configuration\n\nProvider \"google\" requires a project.\n" }, ...cloud()];
  const r = await kuriko(["upgrade", "--dir", a.project, "--dry-run"], { cwd: root, rules });
  assert.equal(r.code, 1, ran(r));
  assert.match(r.stderr, /terraform plan failed \(exit 1\):\nError: Invalid provider configuration/);
  assert.doesNotMatch(r.stderr, /ENOENT|no such file/);
  assert.deepEqual(config(dir), before);
});

test("an install that hasn't sent the usage report is told before it's asked, and gets an ID that isn't its key", async () => {
  const { a, root, dir } = install("0.98.0"); // its config is from before the report
  const before = config(dir);
  const r = await kuriko(["upgrade", "--dir", a.project, "--dry-run"], { cwd: root, rules: cloud() });
  assert.equal(r.code, 0, ran(r));
  assert.match(r.stdout, /From this version, Kuriko sends us a usage report once a day/);
  assert.match(r.stdout, /Counts only, never names or data/);
  assert.deepEqual(config(dir), before);

  // One that already sends it isn't told again.
  const again = install("0.98.0");
  const reportId = usageReportId(ACCESS_KEY);
  writeFileSync(join(again.dir, "terraform.tfvars"), renderTfvars(again.a, "0.98.0", { ...release, reportId }));
  const quiet = await kuriko(["upgrade", "--dir", again.a.project, "--dry-run"], { cwd: again.root, rules: cloud() });
  assert.equal(quiet.code, 0, ran(quiet));
  assert.doesNotMatch(quiet.stdout, /usage report/);

  const vars = renderTfvars(again.a, "0.99.0", { ...release, reportId });
  assert.match(vars, new RegExp(`release_report_id = "${reportId}"`));
  assert.doesNotMatch(vars + renderMain(again.a, "./m", "b", { ...release, reportId }), new RegExp(ACCESS_KEY));
});
