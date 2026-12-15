// kuriko upgrade: moves an install to this CLI's version (a release, or a checkout's commit in
// development). The database is migrated before the new version serves, nothing is ever deleted, and
// the admin sees the change before it happens.
import { MOVED_TARGETS, RETIRED_GRANTS, RETIRED_SECRET_GRANT, planChanges, urls, type Answers } from "./config.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { POLICY_FILE, ensureSecretAccess } from "./policy.ts";
import { has, run } from "./exec.ts";
import * as gcp from "./gcp.ts";
import { REPO, findInstallDir, isAwsInstall, isAzureInstall, listInstallDirs, shortPath, requireInstallsRoot } from "./installs.ts";
import { ensureUpToDate, offerCommit, sameFilesAncestor, versionOrder } from "./gitops.ts";
import { RELEASE, compareReleases, isRelease } from "./release.ts";
import { chooseInstall } from "./status.ts";
import { refuseKurikoRun } from "./kuriko-run.ts";
import { upgradeAzure } from "./upgrade-azure.ts";
import {
  applyPlan, buildImages, commitsBetween, configuredVersion, ensureEventsAgent, ensureRoleDatabaseUrls, requireTerraform, ensureReleaseAccess, finishOwnerSecrets, prepareOwnerSecrets, rotates, storeBeforeSwitch, storeOwnerSecrets, type OwnerSecrets, inState, job, keptRelease, loadAnswers, makePlan, save, snapshotConfig,
  topUpToolAddresses, useReleaseImages, versionTag, writeMain, writeVars,
} from "./steps.ts";
import { bold, confirm, dim, done, say, spinning, step, warn } from "./ui.ts";

const MIGRATE_JOB = "module.kuriko.google_cloud_run_v2_job.migrate";
/** Whether the install's config already has the usage report on. */
const hasUsageReport = (dir: string) => {
  const f = join(dir, "terraform.tfvars");
  return existsSync(f) && /^release_report_id\s*=/m.test(readFileSync(f, "utf8"));
};
const SYMBOL = { create: "+", update: "~", replace: "±", delete: "-" } as const;

type Direction = "same" | "forward" | "backward" | "unknown" | "switch";

/** Where `to` stands relative to the installed `from`. Releases compare as releases, commits by git. */
async function direction(from: string, to: string): Promise<Direction> {
  if (from === "unknown") return "forward";
  if (isRelease(from) && isRelease(to)) {
    const c = compareReleases(from, to);
    return c === 0 ? "same" : c < 0 ? "forward" : "backward";
  }
  if (!isRelease(from) && !isRelease(to)) return versionOrder(REPO, from, to);
  return "switch"; // between a development build and a release
}

export async function upgrade(opts: { dir?: string; allowDirty?: boolean; dryRun?: boolean }) {
  step("Checking this machine");
  await ensureUpToDate(requireInstallsRoot(process.cwd(), opts.dir));
  // Only the tools the installs here need: gcloud for Google Cloud, az for Azure.
  const dirs = opts.dir ? [findInstallDir(opts.dir)] : listInstallDirs();
  if (opts.dir && isAwsInstall(dirs[0]!)) throw new Error(`${shortPath(dirs[0]!)} is in AWS, where kuriko upgrade doesn't work yet (#269). Nothing was changed.`);
  const clouds = new Set(dirs.filter((d) => !isAwsInstall(d)).map((d) => (isAzureInstall(d) ? "az" : "gcloud")));
  for (const cmd of [...clouds, "terraform", ...(RELEASE || !clouds.has("gcloud") ? [] : ["git"])])
    if (!(await has(cmd, cmd === "terraform" ? "-version" : "--version"))) throw new Error(`${cmd} isn't installed.`);
  await requireTerraform();
  const dir = await chooseInstall(
    opts.dir,
    "Which install should be upgraded?",
    ["installed"],
    { partial: "finish it with kuriko install", empty: "nothing to upgrade", unknown: "can't read its state" },
    { azure: true },
  );
  if (isAzureInstall(dir)) return upgradeAzure(dir, opts);
  await gcp.requireSignIn();
  if (!RELEASE && !opts.dryRun) {
    try {
      await run("docker", ["info", "--format", "{{.ServerVersion}}"]);
    } catch {
      throw new Error("Docker isn't running. Start Docker Desktop (it builds Kuriko's images), then run this again.");
    }
  }
  const a = loadAnswers(dir);
  refuseKurikoRun(a, "upgrade");
  const p = await gcp.project(a.project);
  if (!p || p.state !== "ACTIVE") throw new Error(`Project ${a.project} isn't available (deleted, or your account can't see it).`);
  if (!(await inState(dir, "module.kuriko.google_cloud_run_v2_service.web")))
    throw new Error(`${a.project} isn't fully installed yet. Finish it with kuriko install`);
  const u = urls(a, p.number);
  done(`Install ${bold(a.project)} ${dim(`(${shortPath(dir)})`)}`);

  // ------------------------------------------------------------ what changes
  step("What changes");
  const from = configuredVersion(dir) ?? "unknown";
  const to = await versionTag(opts.allowDirty);
  const dir_ = await direction(from, to);
  // Never move an install backwards, or to a version this checkout can't place.
  if (dir_ === "backward")
    throw new Error(
      RELEASE
        ? `${a.project} is on ${from}, newer than this CLI (${to}). Update the CLI first: npm i -g kuriko`
        : `${a.project} is on ${from}, which is newer than this Kuriko checkout (${to}). Pull the Kuriko repo first: git -C ${shortPath(REPO)} pull`,
    );
  if (dir_ === "unknown")
    throw new Error(`${a.project} is on ${from}, which this Kuriko checkout doesn't have. Pull the Kuriko repo first: git -C ${shortPath(REPO)} pull`);

  // Said before the question, to an install whose config doesn't send the report yet.
  const reportsAlready = hasUsageReport(dir);
  // Everything below rewrites the install's config; a dry run or a "no" puts it back.
  const restore = snapshotConfig(dir);
  // Anything failing before the question (a refused plan, a check in the cloud) puts the config back too.
  const { owner, changes } = await prepareUpgrade(dir, a, to).catch((e: unknown) => {
    restore();
    throw e;
  });

  if (from === to && !changes.length) {
    restore();
    done(`Already on ${to}. Nothing to do.`);
    return;
  }
  say(`  Version   ${from === to ? to : `${dim(from)} → ${bold(to)}`}`);
  if (dir_ === "switch")
    warn(isRelease(to) ? `Moves from a development build to release ${to}.` : `Moves from release ${from} to a development build. Use this only for testing.`);
  // An install built from a commit since amended: list what changed since the commit with its files.
  const base = !RELEASE && !isRelease(from) ? ((await sameFilesAncestor(REPO, from, to)) ?? from) : from;
  const commits = dir_ === "forward" && !RELEASE ? await commitsBetween(base, to) : [];
  if (commits.length) {
    say(`  ${commits.length} commit${commits.length === 1 ? "" : "s"}:`);
    for (const c of commits.slice(0, 12)) say(dim(`    ${c}`));
    if (commits.length > 12) say(dim(`    … and ${commits.length - 12} more`));
  }
  say(changes.length ? "  Cloud" : "  Cloud     no resource changes");
  for (const c of changes)
    say(dim(`    ${SYMBOL[c.action]} ${c.address}${RETIRED_GRANTS.has(`module.kuriko.${c.address}`) ? `  (${RETIRED_GRANTS.get(`module.kuriko.${c.address}`)})` : ""}`));
  say(dim("  No data or service is deleted. The database is migrated first; the web app and gateway switch over after."));
  if (RELEASE && !reportsAlready)
    warn(
      "From this version, Kuriko sends us a usage report once a day: your Kuriko version, and how many people built tools,\n" +
        "  how many tools are published, and how many people opened one. Counts only, never names or data. Your admins see\n" +
        "  every report exactly as sent, in Kuriko's admin pages. The first waits a day: to send nothing, set\n" +
        "  usage_report: off in policy.yaml after this upgrade, and run kuriko policy apply.",
    );
  if (rotates(owner))
    warn(
      "This upgrade gives Kuriko a new database password and auth secret, out of Terraform state (the old ones are in it).\n" +
        "  Everyone is signed out once, and AI apps sign in again. The old values are destroyed at the end.",
    );

  if (opts.dryRun) {
    restore();
    say(`\n${dim("Dry run: nothing was changed.")}`);
    return;
  }
  // A question that can't be asked (no terminal) puts the config back too, as a "no" does.
  const yes = await confirm("\nUpgrade?", true).catch((e: unknown) => {
    restore();
    throw e;
  });
  if (!yes) {
    restore();
    say("Nothing was changed.");
    return;
  }

  // ------------------------------------------------------------ do it
  if (!RELEASE) {
    step(`Kuriko's images (version ${to})`);
    await buildImages(a.region, u.registry, to);
  }
  await applyUpgrade(dir, a, owner, changes);
  done(`${a.project} is on ${bold(to)}`);
  say(`\n  ${u.web}`);
  await offerCommit([dir], `Upgrade ${a.project} to Kuriko ${to}${from !== "unknown" && from !== to ? ` (from ${from})` : ""}`);
}

/**
 * Everything before the question: the install's config rewritten for version `to`, its secrets read
 * (or made), and a plan, refused if it would delete anything. Nothing in the cloud changes yet.
 */
async function prepareUpgrade(dir: string, a: Answers, to: string): Promise<{ owner: OwnerSecrets; changes: ReturnType<typeof planChanges> }> {
  if (RELEASE) {
    useReleaseImages(await ensureReleaseAccess(a, to));
    save(dir, a);
  } else useReleaseImages(keptRelease(dir, a));
  // Enough free tool addresses for new tools (the gateway never makes them itself).
  if (await topUpToolAddresses(a)) save(dir, a);
  // The gateway's own database sign-in (installs from before it share the owner's). Terraform reads
  // it by name, so it must exist before the plan; storing it changes nothing that's running.
  await ensureRoleDatabaseUrls(a);
  // Kuriko's own secrets, read back for Terraform, or (once, on installs from before they left
  // Terraform state) made anew. New ones are only stored after the admin says yes.
  const owner = await prepareOwnerSecrets(a);
  save(dir, a);
  // The config is rewritten from the answers, so changes to its template (and module) ship with the version.
  writeMain(dir, a);
  writeVars(dir, a, to);
  await spinning("Preparing Terraform", () => run("terraform", ["init", "-input=false"], { cwd: dir }));
  const { plan } = await spinning("Working out the changes", () => makePlan(dir, "upgrade", null));
  return { owner, changes: planChanges(plan) };
}

/**
 * The upgrade itself, once it's been seen and agreed: the database migrated by the new version first,
 * then the web app and gateway switched over. Images must already be in place.
 */
async function applyUpgrade(dir: string, a: Answers, owner: OwnerSecrets, changes: ReturnType<typeof planChanges>) {
  await ensureEventsAgent(a);

  step("Migrating the database");
  // Only the migrate job moves to the new version first; the running services stay on the old one
  // until the schema is ready. Migrations must keep working for the version still serving.
  // (A release install's first upgrade also creates the pull-through repository the job needs.)
  // New secrets go in now: the migrate job (applied next) sets the database user's password to match.
  await storeOwnerSecrets(a, owner);
  await spinning("Updating the migrate job", () =>
    applyPlan(dir, "upgrade-migrate", [MIGRATE_JOB, ...MOVED_TARGETS, ...(RELEASE ? ["module.kuriko.google_artifact_registry_repository.releases"] : [])]),
  );
  await job(a, "kuriko-migrate", undefined, "Database schema");

  // Before the old project-wide secret access goes, the gateway gets each secret policy.yaml names.
  if (changes.some((c) => `module.kuriko.${c.address}` === RETIRED_SECRET_GRANT)) {
    if (!existsSync(join(dir, POLICY_FILE)))
      warn(`No ${POLICY_FILE}: the gateway won't be able to read data source secrets until one names them (kuriko policy apply).`);
    const added = await spinning("Giving the gateway the secrets policy.yaml names, one by one", () => ensureSecretAccess(a, dir));
    done(added.length ? `The gateway can read ${added.map((s) => s.split("/").pop()).join(", ")}` : "The gateway already reads the secrets policy.yaml names");
  }

  step("Switching to the new version");
  // The new auth secret goes in just before the switch, so the new kuriko-web starts with it.
  await storeBeforeSwitch(a, owner);
  await spinning("Updating the web app and gateway", () => applyPlan(dir, "upgrade", null));
  // Only now, with nothing but the migrate job on the owner's URL: the database's new password.
  await finishOwnerSecrets(dir, a, owner);
}

/**
 * An upgrade with nobody to ask, for Kuriko's provisioner (a managed install, a release version):
 * the same steps as kuriko upgrade, in the same order, still refusing any plan that deletes something.
 */
export async function upgradeUnattended(dir: string, a: Answers, to: string) {
  if (!RELEASE) throw new Error("Unattended upgrades are for release versions only.");
  step(`Upgrading ${a.project} to Kuriko ${to}`);
  const { owner, changes } = await prepareUpgrade(dir, a, to);
  await applyUpgrade(dir, a, owner, changes);
  done(`${a.project} is on ${to}`);
}
