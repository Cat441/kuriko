// kuriko tools remove: removes archived tools for good, the ones you pick. Archiving, in Kuriko or
// from Claude, closes a tool to everyone but keeps everything, so its owner or an admin can restore
// it; nothing in Kuriko deletes one, because the gateway's own identity has no right that deletes
// anything in the cloud. This removes each one you pick with your own Google sign-in: its Cloud Run
// service and every revision, its images, its uploaded and kept sources, then its records, deploys
// and history in the database (in the cloud, as policy apply runs). Its id and address stay
// retired, so the audit log still reads.
import { createGcpCleanup } from "@kuriko/adapter-gcp/cleanup";
import { isKurikoRun, type Answers } from "./config.ts";
import { run } from "./exec.ts";
import * as gcp from "./gcp.ts";
import { ensureUpToDate } from "./gitops.ts";
import { requireInstallsRoot, shortPath } from "./installs.ts";
import { task } from "./policy.ts";
import { chooseInstall } from "./status.ts";
import { inState, loadAnswers } from "./steps.ts";
import { bold, confirm, dim, done, say, selectMany, spinning, step, warn } from "./ui.ts";

/** An archived tool that could be removed (packages/db archivedToolsToRemove), least used first. */
export interface ToolToRemove {
  id: string;
  name: string;
  ownerEmail: string;
  archivedBy: string;
  archivedAt: string;
  records: number;
  deploys: number;
  lastUsed: string | null;
  people30: number;
  peakPeople30: number;
  peakEnded: string | null;
}

const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** 2026-09-12 → "12 Sep 2026". */
const day = (d: string) => `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`;

/** How used it was: whether anyone still is, and its busiest 30 days. */
export const usage = (t: ToolToRemove) =>
  t.lastUsed === null
    ? "never used"
    : `last used ${day(t.lastUsed)}; ${n(t.people30, "person", "people")} in the last 30 days, at most ${n(t.peakPeople30, "person", "people")} (in the 30 days to ${day(t.peakEnded!)})`;

/** What removing a tool does, in one line. */
export const describeTool = (t: ToolToRemove) =>
  `${bold(t.name)} ${dim(`(${t.id}, ${t.ownerEmail})`)}: ${n(t.records, "record")}, ${n(t.deploys, "deploy")}; ${usage(t)}; archived by ${t.archivedBy} on ${day(t.archivedAt.slice(0, 10))}`;

/** Its checklist line, short, and cut to the terminal's width so the list redraws in place. */
const hint = (t: ToolToRemove) => {
  const used = t.lastUsed === null ? "never used" : `last used ${day(t.lastUsed)} · ${t.people30} in the last 30 days · peak ${t.peakPeople30}`;
  const text = `${t.name} · ${used} · ${n(t.records, "record")}`;
  const room = Math.max((process.stdout.columns || 100) - t.id.length - 9, 20);
  return text.length > room ? `${text.slice(0, room - 1)}…` : text;
};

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

export async function tools(ids: string[], opts: { dir?: string; yes?: boolean }) {
  if (opts.yes && !ids.length) throw new Error("Name the tools to remove (kuriko tools remove <id>... --yes): --yes never picks them for you.");
  step("Checking this machine");
  await ensureUpToDate(requireInstallsRoot(process.cwd(), opts.dir));
  const dir = await chooseInstall(opts.dir, "Which install?", ["installed"], { partial: "finish it with kuriko install" });
  const a = loadAnswers(dir);
  if (isKurikoRun(a)) throw new Error(`${a.project} is run by Kuriko. To remove an archived tool for good, ask help@kuriko.dev.`);
  await gcp.requireSignIn({ gcloudOnly: true });
  if (!(await inState(dir, "module.kuriko.google_cloud_run_v2_job.migrate"))) throw new Error(`${a.project} isn't fully installed yet. Finish it with kuriko install`);
  done(`Install ${bold(a.project)} ${dim(`(${shortPath(dir)})`)}`);
  await removeTools(a, ids, { yes: opts.yes });
}

/**
 * Removes the archived tools named (or, with none named, the ones picked from a list), after showing
 * them and asking (unless `yes`). Each one's cloud resources first, then its rows: if the cloud part
 * fails, the tool stays archived, and running this again picks it up. Returns how many were removed.
 */
export async function removeTools(a: Answers, ids: string[], opts: { yes?: boolean } = {}): Promise<number> {
  const archived = await task<ToolToRemove[]>(a, "Looking for archived tools", ["tools-to-remove"], "removing tools");
  if (!archived.length) {
    done("No archived tools. Archive a tool in Kuriko first (its owner or an admin can).");
    return 0;
  }
  const unknown = ids.filter((id) => !archived.some((t) => t.id === id));
  if (unknown.length) throw new Error(`Not archived, so not removed: ${unknown.join(", ")}. Only an archived tool can be removed: archive it in Kuriko first.`);
  const picked = ids.length
    ? archived.filter((t) => ids.includes(t.id))
    : await selectMany(`${n(archived.length, "archived tool")}, least used first. Which should be removed for good?`, archived.map((t) => ({ label: t.id, value: t, hint: hint(t) })), () => false);
  if (!picked.length) {
    say("Nothing picked, so nothing changed.");
    return 0;
  }
  say("");
  say(`  ${n(picked.length, "tool")} to remove for good, with everything ${picked.length === 1 ? "it keeps" : "they keep"}:`);
  for (const t of picked) say(`    ${describeTool(t)}`);
  if (!opts.yes && !(await confirm(`\nRemove ${picked.length === 1 ? "it" : "them"} from ${a.project}? This can't be undone.`, false))) {
    say("Nothing changed.");
    return 0;
  }

  const cloud = createGcpCleanup({ ...cleanupConfig(a), fetch: asYou() });
  const by = await gcp.account();
  const cleared: string[] = [];
  for (const t of picked) {
    try {
      await spinning(`Removing ${t.id} from the cloud (service, revisions, images, sources)`, async () => {
        await cloud.runtime.destroy(t.id);
        await cloud.builder.forget(t.id);
      });
      cleared.push(t.id);
    } catch (e) {
      warn(`Couldn't remove ${t.id} from the cloud, so it stays archived (run this again): ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (!cleared.length) return 0;
  const { removed } = await task<{ removed: string[] }>(a, "Removing them from Kuriko's database, in the cloud", ["tools-remove", by, ...cleared], "removing tools");
  const restored = cleared.filter((id) => !removed.includes(id));
  if (restored.length) warn(`${restored.join(", ")}: restored meanwhile, so ${restored.length === 1 ? "its" : "their"} records stay. ${restored.length === 1 ? "Its" : "Their"} cloud resources were removed: deploy again to bring ${restored.length === 1 ? "it" : "them"} back.`);
  if (removed.length) done(`Removed ${n(removed.length, "tool")} (recorded in the audit log as ${by}): ${removed.join(", ")}`);
  return removed.length;
}
