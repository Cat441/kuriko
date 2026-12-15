// kuriko upgrade, for an install in AWS: the three steps of the Terraform-only guide's "Upgrading"
// (infra/terraform/aws/README.md), in order. The migrate task moves to the new release first (its images
// copied in) and runs; only once the database is migrated do the web app and gateway switch over, ECS
// starting each new version beside the old one. As on the other clouds: the admin sees the changes
// before anything happens, a plan that would delete something is refused, and a dry run or a "no"
// leaves the folder as it was.
import * as aws from "./aws.ts";
import { planChanges, planDeletes, type AwsRelease, type Change } from "./config.ts";
import { run } from "./exec.ts";
import { offerCommit } from "./gitops.ts";
import { awsRelease, chooseImages, outputs, secretsManagerKeys, waitForPushedImages, writeAwsConfig, type AwsInstallAnswers, type Images } from "./install-aws.ts";
import { shortPath } from "./installs.ts";
import { installWhere } from "./jobs.ts";
import { azureDirection } from "./upgrade-azure.ts";
import { applyPlan, configuredVersion, ensureAccessKey, inState, job, loadAnswers, makePlan, save, snapshotConfig } from "./steps.ts";
import { bold, confirm, dim, done, say, spinning, step, warn } from "./ui.ts";

const WEB = 'module.kuriko.aws_ecs_service.apps["web"]';
/** Step 1 of an upgrade: the migrate task's definition, and the copy of the images it needs (which it depends on). */
export const MIGRATE_TARGETS = ['module.kuriko.aws_ecs_task_definition.apps["migrate"]', "module.kuriko.terraform_data.copy"];
const SYMBOL = { create: "+", update: "~", replace: "±", delete: "-" } as const;

export async function upgradeAws(dir: string, opts: { dryRun?: boolean }) {
  const a = loadAnswers(dir, { aws: true }) as AwsInstallAnswers;
  const at = installWhere(a) as aws.AwsInstall;
  await aws.requireSignIn();
  const account = await aws.account();
  if (account !== a.aws.account) throw new Error(`aws is signed in to account ${account}, but ${a.project} is in account ${a.aws.account}. Sign in to that one, then run this again.`);
  if (!(await inState(dir, WEB))) throw new Error(`${a.project} isn't fully installed yet. Finish it with kuriko install`);
  done(`Install ${bold(a.project)} ${dim(`(${shortPath(dir)}, account ${account}, ${a.region})`)}`);

  step("What changes");
  const from = configuredVersion(dir) ?? "unknown";
  const images = await chooseImages();
  const to = images.version;
  // Versions are releases, or (from a checkout) tags that can't be ordered: those count as forward.
  if (from !== "unknown" && azureDirection(from, to) === "backward")
    throw new Error(`${a.project} is on ${from}, newer than this CLI (${to}). Update the CLI first: npm i -g kuriko`);

  // Everything below rewrites the install's folder; a dry run, a "no" or a failure before the question puts it back.
  const restore = snapshotConfig(dir);
  const prepared = await prepareAwsUpgrade(dir, a, at, images).catch((e: unknown) => {
    restore();
    throw e;
  });
  const { changes } = prepared;
  if (from === to && !changes.length) {
    restore();
    done(`Already on ${to}. Nothing to do.`);
    return;
  }
  say(`  Version   ${from === to ? to : `${dim(from)} → ${bold(to)}`}`);
  say(changes.length ? "  AWS" : "  AWS       no resource changes");
  for (const c of changes) say(dim(`    ${SYMBOL[c.action]} ${c.address}`));
  say(dim("  No data or service is deleted. The database is migrated first; the web app and gateway switch over after,"));
  say(dim("  each starting the new version beside the old one, so nobody sees a gap."));
  if (opts.dryRun) {
    restore();
    say(`\n${dim("Dry run: nothing was changed.")}`);
    return;
  }
  const yes = await confirm("\nUpgrade?", true).catch((e: unknown) => {
    restore();
    throw e;
  });
  if (!yes) {
    restore();
    say("Nothing was changed.");
    return;
  }

  await applyAwsUpgrade(dir, a, from, to, prepared.release);
  done(`${a.project} is on ${bold(to)}`);
  say(`\n  ${(await outputs(dir)).web_url}`);
  await offerCommit([dir], `Upgrade ${a.project} to Kuriko ${to}${from !== "unknown" && from !== to ? ` (from ${from})` : ""}`);
}

/**
 * Everything before the question: access to the new release (or, from a checkout, its images pushed),
 * the folder rewritten for `to` with this CLI's module, and the plan of where it ends up, refused if it
 * would delete anything. Nothing in AWS changes yet, apart from pushed images.
 */
async function prepareAwsUpgrade(dir: string, a: AwsInstallAnswers, at: aws.AwsInstall, images: Images) {
  let release: AwsRelease | null = null;
  if (!images.pushed) release = awsRelease((await ensureAccessKey(a, images.version, secretsManagerKeys(at))).reportId);
  a.aws.pushedImages = images.pushed || undefined;
  save(dir, a);
  writeAwsConfig(dir, a, images.version, release);
  await spinning("Preparing Terraform", () => run("terraform", ["init", "-input=false", "-reconfigure"], { cwd: dir }));
  if (images.pushed) await waitForPushedImages(dir, at, a.aws.account, images.version);
  const { plan } = await spinning("Working out the changes", () => makePlan(dir, "upgrade", null));
  const deletes = planDeletes(plan);
  if (deletes.length) throw new Error(`This would delete or replace existing resources, which Kuriko never does on its own:\n${deletes.map((d) => `  ${d}`).join("\n")}\nNothing was changed.`);
  return { release, changes: planChanges(plan) as Change[] };
}

/**
 * The upgrade itself, once agreed: the guide's three steps. Step 1 moves only the migrate task (and the
 * copy of the images it runs) to the new release; step 2 runs it; step 3 moves everything else. A
 * failed migration stops before step 3, with the running apps still on the old version.
 */
async function applyAwsUpgrade(dir: string, a: AwsInstallAnswers, from: string, to: string, release: AwsRelease | null) {
  step("Migrating the database");
  if (from !== "unknown" && from !== to) {
    writeAwsConfig(dir, a, from, release, to);
    await spinning(`Moving the migrate task to ${to}${release ? " (copying its images in)" : ""}`, () => applyPlan(dir, "upgrade-migrate", MIGRATE_TARGETS));
  }
  try {
    await job(installWhere(a), "kuriko-migrate", undefined, "Database schema");
  } catch (e) {
    warn(`The web app and gateway are still on ${from}. Fix what stopped the migration, then run kuriko upgrade again.`);
    throw e;
  }
  writeAwsConfig(dir, a, to, release);

  step("Switching to the new version");
  await spinning("Updating the web app and gateway", () => applyPlan(dir, "upgrade", null));
}
