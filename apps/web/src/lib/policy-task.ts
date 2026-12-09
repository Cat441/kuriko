// Plan and apply of an install's policy.yaml, inside the migrate job. This is an interface teams call
// from their own pipelines (infra/terraform/gcp/README.md), so keep it working:
//
//   scripts/policy.ts plan  <file>
//   scripts/policy.ts apply <file> <plan hash>
//
// <file> is policy.yaml in base64, gzipped or not. The answer is one log line, RESULT_PREFIX then JSON;
// the run fails (exit 1, with the reason in its logs) if the file is invalid or nothing was applied.
// plan changes nothing. apply refuses if the install's access changed since the plan with that hash.
//
// Two more arguments are for the kuriko CLI, which checks secrets itself and may act for someone else:
//   --access-checked   skip the check that data_source_secrets lists every secret the file names
//   --by=<name>        who the caller says is applying; recorded beside who Google says started the run
import { gunzipSync } from "node:zlib";
import { describeChange, diffPolicy, secretRefIn, secretsOf, secretsSetting, type PolicyState } from "@kuriko/access";
import { readPolicyFile } from "@kuriko/access/policy-yaml";
import type { JobRun } from "@kuriko/adapter-core";
import { applyPolicy, lastPolicyApply, policyHash, readPolicyState, type Sql } from "@kuriko/db";

export const RESULT_PREFIX = "KURIKO_RESULT ";
const USAGE = "usage: scripts/policy.ts plan <base64 policy.yaml> | apply <base64 policy.yaml> <plan hash>";

export interface PolicyTask {
  mode: "plan" | "apply";
  text: string;
  hash?: string;
  by?: string;
  accessChecked: boolean;
}

export function policyTask(argv: readonly string[]): PolicyTask {
  const flags = argv.filter((a) => a.startsWith("--"));
  const [mode, file, hash, ...more] = argv.filter((a) => !a.startsWith("--"));
  const unknown = flags.find((f) => f !== "--access-checked" && !f.startsWith("--by="));
  if (unknown) throw new Error(`Unknown option: ${unknown}`);
  if ((mode !== "plan" && mode !== "apply") || !file || more.length || (mode === "apply") !== Boolean(hash)) throw new Error(USAGE);
  return { mode, text: decode(file), hash, by: flags.find((f) => f.startsWith("--by="))?.slice(5) || undefined, accessChecked: flags.includes("--access-checked") };
}

function decode(b64: string) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new Error("The policy file should be passed as base64, on one line.");
  const bytes = Buffer.from(b64, "base64");
  const gzipped = bytes[0] === 0x1f && bytes[1] === 0x8b;
  return (gzipped ? gunzipSync(bytes, { maxOutputLength: 4 * 1024 * 1024 }) : bytes).toString("utf8");
}

/**
 * The secrets the file names must be in the module's data_source_secrets, which is what lets the gateway
 * read them (and Terraform can't apply a secret that doesn't exist). The job itself sees no secrets.
 */
export function checkSecretsListed(want: PolicyState, project: string, listed: string | undefined) {
  const named = secretsOf(want);
  if (!named.length) return;
  if (listed === undefined)
    throw new Error("This install's Terraform module is older than its migrate image, so the job can't check the secrets the file names. Apply the module at the same release, then run this again.");
  const readable = new Set((JSON.parse(listed) as string[]).map(secretRefIn(project)));
  const missing = named.filter((s) => !readable.has(s));
  if (missing.length)
    throw new Error(
      `Kuriko isn't allowed to read ${missing.join(", ")}. Add this to the Kuriko module in your Terraform and apply it, then run this again:\n  ${secretsSetting(named, project)}`,
    );
}

/** Who the audit log names: who Google says started the run, and anyone the caller says it's for. */
export async function appliedBy(job: Pick<JobRun, "startedBy">, claimed: string | undefined): Promise<string> {
  let started: string;
  try {
    started = await job.startedBy();
  } catch (e) {
    // Only while an upgrade is half done (the new image, the old module). A name has to come from somewhere.
    if (claimed) return `${claimed} (not verified)`;
    throw new Error(`Nothing was applied: the job can't tell who started it (${e instanceof Error ? e.message : e}). Apply the Kuriko Terraform module at the same release as this image, then run this again.`);
  }
  return !claimed || claimed.toLowerCase() === started.toLowerCase() ? started : `${claimed} (via ${started})`;
}

/** Runs one task and gives back the lines to print, the result line last. */
export async function runPolicyTask(task: PolicyTask, deps: { sql: Sql; job: JobRun; dataSourceSecrets: string | undefined }): Promise<string[]> {
  const project = await deps.job.project();
  const want = readPolicyFile(task.text, project);
  if (!task.accessChecked) checkSecretsListed(want, project, deps.dataSourceSecrets);
  const result = (r: object) => RESULT_PREFIX + JSON.stringify({ version: 1, mode: task.mode, ...r });
  const lines = (changes: ReturnType<typeof diffPolicy>) => changes.map((c) => `${{ add: "+", change: "~", remove: "-" }[c.op]} ${describeChange(c)}`);

  if (task.mode === "plan") {
    const have = await readPolicyState(deps.sql);
    const changes = diffPolicy(have, want);
    const hash = policyHash(have);
    return [
      ...(changes.length ? lines(changes) : ["No changes."]),
      `Plan only: nothing was changed. Plan hash: ${hash}`,
      result({ hash, changes: changes.map((c) => ({ ...c, description: describeChange(c) })), connectors: have.connectors, lastApply: await lastPolicyApply(deps.sql) }),
    ];
  }
  const by = await appliedBy(deps.job, task.by);
  const changes = await applyPolicy(deps.sql, want, { by, expect: task.hash });
  return [
    ...lines(changes),
    `Applied ${changes.length} change${changes.length === 1 ? "" : "s"}, recorded in the audit log as ${by}`,
    result({ changes: changes.map((c) => ({ ...c, description: describeChange(c) })), appliedBy: by }),
  ];
}
