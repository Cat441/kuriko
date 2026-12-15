// kuriko destroy, for an install in AWS: everything Kuriko made in the account goes, after saying
// exactly what goes and what stays, and after the admin types the install's name. In order: the tools'
// functions (made by the gateway, not Terraform, and holding the tools' network connector), deletion
// protection off (one targeted apply that may change nothing else), terraform destroy, then Kuriko's own
// secrets (made by install, not Terraform). The company's own secrets, the state bucket and the IdP stay.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { secretLabel } from "@kuriko/access";
import * as aws from "./aws.ts";
import { AUTH_SECRET, DATABASE_URL_SECRET, GATEWAY_DATABASE_URL_SECRET, IDP_SECRET, WEB_DATABASE_URL_SECRET, type Answers, type AwsAnswers } from "./config.ts";
import { checkUnlockPlan } from "./destroy.ts";
import { run, runJson } from "./exec.ts";
import { offerCommit } from "./gitops.ts";
import { resources, shortPath, type State } from "./installs.ts";
import { installWhere } from "./jobs.ts";
import { POLICY_FILE, readPolicyFile } from "./policy.ts";
import { RELEASE_TOKEN_SECRET } from "./release.ts";
import { loadAnswers } from "./steps.ts";
import { ask, bold, dim, done, red, say, step } from "./ui.ts";

type AwsInstallAnswers = Answers & { aws: AwsAnswers };

const M = "module.kuriko";
/** What deletion_protection guards in the AWS module: one targeted apply turns it off just before destroy. */
export const AWS_UNLOCK = [`${M}.aws_db_instance.kuriko`, `${M}.aws_ecr_repository.kuriko`, `${M}.module.tools.aws_s3_bucket.tools`, `${M}.aws_secretsmanager_secret.events_key`];
/** The settings that follow deletion_protection there, and nothing else. */
export const AWS_UNLOCK_FIELDS = new Set(["deletion_protection", "skip_final_snapshot", "final_snapshot_identifier", "force_destroy", "force_delete", "recovery_window_in_days"]);
/** Kuriko's own secrets: made by install (never Terraform), useless once the database is gone. */
export const AWS_OWN_SECRETS = [DATABASE_URL_SECRET, WEB_DATABASE_URL_SECRET, GATEWAY_DATABASE_URL_SECRET, AUTH_SECRET];

/** What destroy removes, as lines for a person to read, from the install's state. */
export function awsDeletes(state: State, a: AwsInstallAnswers): string[] {
  const types = new Set(resources(state).filter((r) => r.mode === "managed" && r.address.startsWith(`${M}.`)).map((r) => r.type));
  if (!types.size) throw new Error("This install has no Kuriko resources in its state (already destroyed, or never installed).");
  const d = a.aws.domains;
  const lines: [string, string][] = [
    ["aws_db_instance", `The database ${a.project} (RDS), with all of Kuriko's data. No final snapshot is kept.`],
    ["aws_ecs_cluster", `Kuriko's apps (ECS cluster ${a.project}: web, gateway, migrate) and their roles and logs`],
    ["aws_cloudfront_distribution", `Kuriko's addresses: ${d.web}, ${d.gateway} and *.${d.tools} (CloudFront, certificates, DNS records)`],
    ["aws_lb", "The load balancer, and Kuriko's network (VPC, NAT gateway, subnets)"],
    ["aws_ecr_repository", "Kuriko's image repositories"],
    ["aws_s3_bucket", "The tools' bucket: every tool's uploaded files and builds"],
    ["aws_codebuild_project", "The tools' build project and the image copy"],
    ["aws_secretsmanager_secret", "The deploy events' key (kuriko-events-key)"],
  ];
  return lines.filter(([t]) => types.has(t)).map(([, l]) => l);
}

export async function destroyAws(dir: string, opts: { dryRun?: boolean; confirm?: string }) {
  const a = loadAnswers(dir, { aws: true }) as AwsInstallAnswers;
  const at = installWhere(a) as aws.AwsInstall;
  await aws.requireSignIn();
  const account = await aws.account();
  if (account !== a.aws.account) throw new Error(`aws is signed in to account ${account}, but ${a.project} is in account ${a.aws.account}. Sign in to that one, then run this again.`);
  const tf = (args: string[], inherit = false) => run("terraform", args, { cwd: dir, inherit });
  done(`Install ${bold(a.project)} ${dim(`(${shortPath(dir)}, account ${account}, ${a.region})`)}`);

  step("Reading the install");
  await tf(["init", "-input=false"]);
  const deletes = awsDeletes(await runJson<State>("terraform", ["show", "-json"], { cwd: dir }), a);
  const tools = await aws.toolFunctions(at);
  // Data source credentials are the company's: kept. They're whatever policy.yaml names.
  const policyFile = join(dir, POLICY_FILE);
  const store = aws.secretArnPrefix(a.region, a.aws.account);
  const sourceSecrets = existsSync(policyFile)
    ? [...new Set(readPolicyFile(readFileSync(policyFile, "utf8"), store).connectors.flatMap((c) => (c.secretRef ? [secretLabel(c.secretRef, store)] : [])))]
    : [];

  say(`\n${bold(`Destroying Kuriko ${a.project} (account ${a.aws.account}, ${a.region}) deletes, permanently:`)}`);
  for (const t of tools) say(`  ${red("✗")} Tool ${t} (Web Function)`);
  for (const d of deletes) say(`  ${red("✗")} ${d}`);
  say(`  ${red("✗")} Kuriko's own secrets: ${AWS_OWN_SECRETS.join(", ")}`);
  say(`\n${bold("It keeps:")}`);
  const kept = [
    `Your sign-in app's client secret (${IDP_SECRET}) and Kuriko's access key (${RELEASE_TOKEN_SECRET}), in Secrets Manager`,
    ...sourceSecrets.map((s) => `Your data source credential ${s}`),
    `Terraform state in s3://${a.aws.stateBucket}`,
    "Your Route 53 zones (only Kuriko's records in them go)",
  ];
  for (const k of kept) say(`  ${dim("•")} ${k}`);

  if (opts.dryRun) {
    say(`\n${dim("Dry run: nothing was changed.")}`);
    return;
  }
  // --confirm is the same answer given up front, for runs with no terminal to type into.
  const typed = opts.confirm ?? (await ask(`\nType the install's name (${a.project}) to destroy it: `));
  if (typed !== a.project) {
    say("That doesn't match. Nothing was changed.");
    return;
  }

  if (tools.length) {
    step(`Deleting ${tools.length} tool${tools.length === 1 ? "" : "s"}`);
    for (const t of tools) {
      await aws.deleteToolFunction(at, t);
      done(t);
    }
  }

  step("Turning off deletion protection");
  const unlock = ".kuriko-unlock.plan";
  try {
    await tf(["plan", "-input=false", "-var", "deletion_protection=false", ...AWS_UNLOCK.map((t) => `-target=${t}`), `-out=${unlock}`]);
    const problems = checkUnlockPlan(JSON.parse(await tf(["show", "-json", unlock])), AWS_UNLOCK_FIELDS);
    if (problems.length)
      throw new Error(
        `The install's config doesn't match what's deployed, so turning off protection would change more than that:\n` +
          `${problems.map((p) => `  ${p}`).join("\n")}\nApply the config first (kuriko upgrade), then run destroy again.`,
      );
    await tf(["apply", "-input=false", unlock], true);
  } finally {
    // A saved plan can hold sensitive values; never leave one in the install folder.
    rmSync(join(dir, unlock), { force: true });
  }
  done("Deletion protection is off");

  step("Destroying everything else (the database and CloudFront take a while)");
  await tf(["destroy", "-input=false", "-auto-approve", "-var", "deletion_protection=false"], true);
  for (const s of AWS_OWN_SECRETS) await aws.deleteSecret(at, s);
  done(`Deleted Kuriko's own secrets: ${AWS_OWN_SECRETS.join(", ")}`);

  say(`\n${bold(`Kuriko is gone from account ${a.aws.account} (${a.region}).`)} Still there, by design:`);
  for (const k of kept) say(`  ${dim("•")} ${k}`);
  say(`\n${bold("Outside AWS")} (yours to remove if you're done with Kuriko):`);
  say(`  ${dim("•")} Kuriko's sign-in app in your identity provider, and the ${a.adminsGroup} / ${a.buildersGroup} groups`);
  // Its config describes nothing now; the state bucket keeps the history.
  await offerCommit([dir], `Destroy ${a.project}`, { remove: true });
}
