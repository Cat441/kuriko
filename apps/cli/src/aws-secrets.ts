// The secrets an AWS install's gateway may read: the module's data_source_secrets, in the install's
// main.tf. On AWS only the module grants that access (each secret by its ARN in the gateway's role), so
// with an install folder, kuriko policy apply changes the list in main.tf and applies just what it
// feeds: the gateway's role policy, and the task definitions and services that carry the list.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withAwsDataSourceSecrets, type Answers, type AwsAnswers } from "./config.ts";
import { run } from "./exec.ts";
import { applyPlan, save } from "./steps.ts";

type AwsInstall = Answers & { aws: AwsAnswers };

/** What the list feeds. Targets bring what they depend on (the secrets' lookups) with them. */
export const AWS_SECRET_TARGETS = ["module.kuriko.aws_iam_role_policy.gateway_secrets", "module.kuriko.aws_ecs_task_definition.apps", "module.kuriko.aws_ecs_service.apps"];

/**
 * The secrets policy.yaml names (as references: the partial ARN `store` plus a name, for one in the
 * install's account and region, or a full ARN), as data_source_secrets entries: a name for one of the
 * install's own, the ARN for one elsewhere.
 */
export function awsSourceSecrets(refs: readonly string[], store: string): string[] {
  return [...new Set(refs.map((r) => (r.startsWith(store) ? r.slice(store.length) : r)))].sort();
}

/** Sets the module's data_source_secrets to `list`, in the answers and main.tf, and applies what it feeds. */
export async function applyAwsDataSourceSecrets(dir: string, a: AwsInstall, list: string[]) {
  const main = join(dir, "main.tf");
  const before = { main: readFileSync(main, "utf8"), list: a.aws.dataSourceSecrets };
  writeFileSync(main, withAwsDataSourceSecrets(before.main, list));
  a.aws.dataSourceSecrets = list;
  save(dir, a);
  try {
    await run("terraform", ["init", "-input=false"], { cwd: dir });
    await applyPlan(dir, "policy-secrets", AWS_SECRET_TARGETS);
  } catch (e) {
    // Not applied: the folder goes back to saying what the install has.
    writeFileSync(main, before.main);
    a.aws.dataSourceSecrets = before.list;
    save(dir, a);
    throw e;
  }
}
