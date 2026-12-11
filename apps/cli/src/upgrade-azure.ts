// kuriko upgrade, for an install in Azure: the three steps of the Terraform-only guide's "Upgrading"
// (infra/terraform/azure/README.md), in order. The migrate job moves to the new release first and runs;
// only once the database is migrated do the web app and gateway switch over, each starting the new
// version beside the old one. As on Google Cloud: the admin sees the changes before anything happens,
// a plan that would delete something is refused, and a dry run or a "no" leaves the folder as it was.
import { ADDRESSES_MIN_FREE, azureAddressCount, planChanges, type Change } from "./config.ts";
import { poolTags } from "./addresses.ts";
import * as azure from "./azure.ts";
import { run } from "./exec.ts";
import { offerCommit } from "./gitops.ts";
import { azureRelease, ensurePullToken, outputs, releaseVersion, requireTenant, useDbPassword, vaultKeys, writeAzureConfig, type AzureInstall } from "./install-azure.ts";
import { shortPath } from "./installs.ts";
import { installWhere } from "./jobs.ts";
import { task } from "./policy.ts";
import { compareReleases, isRelease } from "./release.ts";
import { applyPlan, configuredVersion, ensureAccessKey, inState, job, loadAnswers, makePlan, save, snapshotConfig } from "./steps.ts";
import { bold, confirm, dim, done, say, spinning, step, warn } from "./ui.ts";

const WEB = "module.kuriko.azurerm_container_app.web";
const MIGRATE_JOB = "module.kuriko.azurerm_container_app_job.migrate";
const SYMBOL = { create: "+", update: "~", replace: "±", delete: "-" } as const;

/**
 * Where `to` stands relative to the installed `from`. Azure installs always run published images, so
 * versions are releases; a test registry's names (from a checkout) can't be ordered, and count as forward.
 */
export function azureDirection(from: string, to: string): "same" | "forward" | "backward" {
  if (from === to) return "same";
  if (isRelease(from) && isRelease(to)) return compareReleases(from, to) < 0 ? "forward" : "backward";
  return "forward";
}

export async function upgradeAzure(dir: string, opts: { dryRun?: boolean }) {
  const a = loadAnswers(dir, { azure: true }) as AzureInstall;
  await azure.requireSignIn();
  requireTenant(await azure.currentSubscription(), a.azure.subscription, a.azure.tenant);
  if (!(await inState(dir, WEB))) throw new Error(`${a.project} isn't fully installed yet. Finish it with kuriko install`);
  done(`Install ${bold(a.project)} ${dim(`(${shortPath(dir)}, in Azure)`)}`);

  step("What changes");
  const from = configuredVersion(dir) ?? "unknown";
  const to = await releaseVersion();
  if (from !== "unknown" && azureDirection(from, to) === "backward")
    throw new Error(`${a.project} is on ${from}, newer than this CLI (${to}). Update the CLI first: npm i -g kuriko`);

  // Everything below rewrites the install's folder; a dry run, a "no" or a failure before the question puts it back.
  const restore = snapshotConfig(dir);
  const prepared = await prepareAzureUpgrade(dir, a, to).catch((e: unknown) => {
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
  say(changes.length ? "  Azure" : "  Azure     no resource changes");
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

  await applyAzureUpgrade(dir, a, from, to, prepared.release);
  done(`${a.project} is on ${bold(to)}`);
  say(`\n  ${(await outputs(dir)).web_url}`);
  await offerCommit([dir], `Upgrade ${a.project} to Kuriko ${to}${from !== "unknown" && from !== to ? ` (from ${from})` : ""}`);
}

/**
 * Everything before the question: access to the new release, enough tool addresses, the folder
 * rewritten for `to` with this CLI's module, and the plan of where it ends up, refused if it would
 * delete anything. Nothing in Azure changes yet.
 */
async function prepareAzureUpgrade(dir: string, a: AzureInstall, to: string) {
  const { reportId } = await ensureAccessKey(a, to, vaultKeys(a));
  const release = azureRelease(reportId);
  await topUpAzureAddresses(a);
  save(dir, a);
  await useDbPassword(a);
  writeAzureConfig(dir, a, to, release);
  await spinning("Preparing Terraform", () => run("terraform", ["init", "-input=false", "-reconfigure"], { cwd: dir }));
  const { plan } = await spinning("Working out the changes", () => makePlan(dir, "upgrade", null));
  return { release, changes: planChanges(plan) as Change[] };
}

/** Enough free tool addresses for new tools: the module's count raised once fewer than ADDRESSES_MIN_FREE are free. */
async function topUpAzureAddresses(a: AzureInstall) {
  const where = installWhere(a) as azure.AzureInstall;
  const pool = poolTags(await spinning("Reading the gateway's tool addresses", () => azure.containerApp(where, "kuriko-gateway")));
  const { taken } = await task<{ taken: string[] }>(where, "Checking which tool addresses are in use", ["tool-addresses"], "tool addresses");
  const count = azureAddressCount(a.azure.toolAddressCount, pool, new Set(taken));
  if (count === a.azure.toolAddressCount) return;
  done(`${count - a.azure.toolAddressCount} new tool addresses ${dim(`(fewer than ${ADDRESSES_MIN_FREE} were free)`)}`);
  a.azure.toolAddressCount = count;
}

/**
 * The upgrade itself, once agreed: the guide's three steps. Step 1 moves only the migrate job (and what
 * it needs) to the new release; step 2 runs it; step 3 moves everything else. A failed migration stops
 * before step 3, with the running apps still on the old version.
 */
async function applyAzureUpgrade(dir: string, a: AzureInstall, from: string, to: string, release: ReturnType<typeof azureRelease>) {
  step("Migrating the database");
  if (from !== "unknown" && from !== to) {
    writeAzureConfig(dir, a, from, release, to);
    await spinning(`Moving the migrate job to ${to}`, () => applyPlan(dir, "upgrade-migrate", [MIGRATE_JOB]));
  }
  try {
    await job(installWhere(a), "kuriko-migrate", undefined, "Database schema");
  } catch (e) {
    warn(`The web app and gateway are still on ${from}. Fix what stopped the migration, then run kuriko upgrade again.`);
    throw e;
  }
  writeAzureConfig(dir, a, to, release);

  step("Switching to the new version");
  await spinning("Updating the web app and gateway", () => applyPlan(dir, "upgrade", null));
  await ensurePullToken(a, await outputs(dir));
}
