// kuriko tools cleanup: removes the tools an admin deleted in Kuriko. Deleting there closes a tool to
// everyone at once, but leaves it in place (an admin can still undo it), because the gateway's own
// identity has no right that deletes anything in the cloud. This removes each one for good, with your
// own Google sign-in: its Cloud Run service and every revision, its images, its uploaded and kept
// sources, then its records, deploys and history in the database (in the cloud, as policy apply
// runs). Its id and address stay retired, so the audit log still reads. Also run by kuriko upgrade.
import { createGcpCleanup } from "@kuriko/adapter-gcp/cleanup";
import { isKurikoRun, type Answers } from "./config.ts";
import { run } from "./exec.ts";
import * as gcp from "./gcp.ts";
import { ensureUpToDate } from "./gitops.ts";
import { requireInstallsRoot, shortPath } from "./installs.ts";
import { task } from "./policy.ts";
import { chooseInstall } from "./status.ts";
import { inState, loadAnswers } from "./steps.ts";
import { bold, confirm, dim, done, say, spinning, step, warn } from "./ui.ts";

/** A deleted tool waiting to be removed (packages/db toolsToRemove). */
export interface ToolToRemove {
  id: string;
  name: string;
  ownerEmail: string;
  deletedBy: string;
  deletedAt: string;
  records: number;
  deploys: number;
}

const n = (k: number, one: string) => `${k} ${one}${k === 1 ? "" : "s"}`;

/** What removing a tool does, in one line. */
export const describeTool = (t: ToolToRemove) =>
  `${bold(t.name)} ${dim(`(${t.id}, ${t.ownerEmail})`)}: ${n(t.records, "record")}, ${n(t.deploys, "deploy")}; deleted by ${t.deletedBy} on ${t.deletedAt.slice(0, 10)}`;

/** Names Terraform gives the install's sources bucket and tools repository (infra/terraform/gcp). */
export const cleanupConfig = (a: Pick<Answers, "project" | "region">) => ({
  project: a.project,
  region: a.region,
  sourcesBucket: `${a.project}-kuriko-sources`,
  toolsRepository: `${a.region}-docker.pkg.dev/${a.project}/kuriko-tools`,
});

/** fetch as whoever is signed in to gcloud (a fresh token every few minutes). */
function asYou(): (url: string, init?: RequestInit) => Promise<Response> {
  let token: { value: string; until: number } | null = null;
  return async (url, init = {}) => {
    if (!token || Date.now() > token.until) token = { value: (await run("gcloud", ["auth", "print-access-token"])).trim(), until: Date.now() + 5 * 60_000 };
    return fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token.value}` } });
  };
}

export async function tools(opts: { dir?: string; yes?: boolean }) {
  step("Checking this machine");
  await ensureUpToDate(requireInstallsRoot(process.cwd(), opts.dir));
  const dir = await chooseInstall(opts.dir, "Which install?", ["installed"], { partial: "finish it with kuriko install" });
  const a = loadAnswers(dir);
  if (isKurikoRun(a)) throw new Error(`${a.project} is run by Kuriko, which removes its deleted tools for you. (Not yet: until then, ask help@kuriko.dev.)`);
  await gcp.requireSignIn({ gcloudOnly: true });
  if (!(await inState(dir, "module.kuriko.google_cloud_run_v2_job.migrate"))) throw new Error(`${a.project} isn't fully installed yet. Finish it with kuriko install`);
  done(`Install ${bold(a.project)} ${dim(`(${shortPath(dir)})`)}`);
  await cleanupTools(a, { yes: opts.yes });
}

/**
 * Removes every deleted tool, after showing them and asking (unless `yes`). Each one's cloud
 * resources first, then its rows: if the cloud part fails, the tool stays deleted, and running
 * this again picks it up. Returns how many were removed.
 */
export async function cleanupTools(a: Answers, opts: { yes?: boolean; quiet?: boolean } = {}): Promise<number> {
  const waiting = await task<ToolToRemove[]>(a, "Looking for deleted tools", ["tools-to-remove"], "deleting tools");
  if (!waiting.length) {
    if (!opts.quiet) done("No deleted tools to remove");
    return 0;
  }
  say("");
  say(`  ${n(waiting.length, "deleted tool")} to remove for good, with everything they keep:`);
  for (const t of waiting) say(`    ${describeTool(t)}`);
  say(dim("  An admin can still undo a delete in Admin → Tools until this runs."));
  if (!opts.yes && !(await confirm(`\nRemove ${waiting.length === 1 ? "it" : "them"} from ${a.project}? This can't be undone.`, false))) {
    say("Nothing changed.");
    return 0;
  }

  const cloud = createGcpCleanup({ ...cleanupConfig(a), fetch: asYou() });
  const by = await gcp.account();
  const cleared: string[] = [];
  for (const t of waiting) {
    try {
      await spinning(`Removing ${t.id} from the cloud (service, revisions, images, sources)`, async () => {
        await cloud.runtime.destroy(t.id);
        await cloud.builder.forget(t.id);
      });
      cleared.push(t.id);
    } catch (e) {
      warn(`Couldn't remove ${t.id} from the cloud, so it stays deleted (run this again): ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (!cleared.length) return 0;
  const { removed } = await task<{ removed: string[] }>(a, "Removing them from Kuriko's database, in the cloud", ["tools-remove", by, ...cleared], "deleting tools");
  const undone = cleared.filter((id) => !removed.includes(id));
  if (undone.length) warn(`${undone.join(", ")}: an admin undid the delete meanwhile, so ${undone.length === 1 ? "its" : "their"} records stay. Its cloud resources were removed; deploy it again to bring it back.`);
  if (removed.length) done(`Removed ${n(removed.length, "tool")} (recorded in the audit log as ${by}): ${removed.join(", ")}`);
  return removed.length;
}
