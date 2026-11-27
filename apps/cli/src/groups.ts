// kuriko groups: the company's Google Groups, so access in policy.yaml can name them exactly. Kuriko
// never copies membership: policy.yaml names groups, and each person's groups are read from Google
// Workspace when they sign in. A new install's policy.yaml starts with a snapshot of the list, as
// comments to copy from.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { groupName, isSystemGroup } from "@kuriko/access";
import { isKurikoRun, type Answers } from "./config.ts";
import * as gcp from "./gcp.ts";
import { ensureUpToDate } from "./gitops.ts";
import { requireInstallsRoot, shortPath } from "./installs.ts";
import { POLICY_FILE, readPolicyFile } from "./policy.ts";
import { chooseInstall } from "./status.ts";
import { loadAnswers } from "./steps.ts";
import { bold, dim, done, green, say, spinning, step, warn } from "./ui.ts";

/** How many groups a new policy.yaml lists; the rest are a `kuriko groups` away. */
export const SNAPSHOT_LIMIT = 40;

export { isSystemGroup } from "@kuriko/access";

/** Every group in the install's Workspace the admin can see, or null if they can't list them. */
export async function workspaceGroups(a: Pick<Answers, "project" | "domain">): Promise<gcp.WorkspaceGroup[] | null> {
  const orgs = await gcp.organizations().catch(() => []);
  const customerId = (orgs.find((o) => o.name === a.domain) ?? orgs[0])?.customerId;
  if (!customerId) return null;
  const all = await gcp.listGroups(a.project, customerId).catch(() => null);
  return all && all.filter((g) => !isSystemGroup(g.email));
}

/**
 * The groups snapshot for a new policy.yaml: comments only, so it grants nothing. Kuriko's own
 * admin and builder groups are already in roles, so they're left out.
 */
export function renderGroups(groups: readonly gcp.WorkspaceGroup[], a: Pick<Answers, "project" | "domain" | "adminsGroup" | "buildersGroup">): string {
  const others = groups.filter((g) => g.email !== a.adminsGroup && g.email !== a.buildersGroup);
  const head = `# Groups in ${a.domain} when this file was made (kuriko groups lists them now).
# Name one in roles or access to give its members something; groups not named here get nothing.`;
  if (!others.length) return `${head}\n#   (none besides the two above)\n`;
  const shown = others.slice(0, SNAPSHOT_LIMIT);
  const width = Math.max(...shown.map((g) => g.email.length));
  const lines = shown.map((g) => `#   ${g.name && g.name.toLowerCase() !== g.email.split("@")[0] ? `${g.email.padEnd(width)}   ${g.name}` : g.email}`);
  if (others.length > shown.length) lines.push(`#   … and ${others.length - shown.length} more`);
  return `${head}\n${lines.join("\n")}\n`;
}

/** Where policy.yaml already uses a group: its role, and what it's granted. */
function usesOf(dir: string, project: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const file = join(dir, POLICY_FILE);
  if (!existsSync(file)) return out;
  const s = readPolicyFile(readFileSync(file, "utf8"), project);
  const add = (g: string, what: string) => out.set(g, [...(out.get(g) ?? []), what]);
  for (const r of s.roles) add(r.group, r.role);
  for (const g of s.grants) add(g.group, `${g.access} ${g.connector}`);
  return out;
}

export async function groups(opts: { dir?: string; search?: string }) {
  step("Checking this machine");
  await ensureUpToDate(requireInstallsRoot(process.cwd(), opts.dir));
  const dir = await chooseInstall(opts.dir, "Which install's groups?", ["installed", "partial"]);
  const a = loadAnswers(dir);
  const byKuriko = isKurikoRun(a);
  await gcp.requireSignIn(byKuriko ? { gcloudOnly: true } : {});
  done(`Install ${bold(a.project)} ${dim(`(${shortPath(dir)})`)}`);
  // Only Google Workspace can be listed: other providers' groups come in their sign-in token. An
  // operator's install for a customer (kuriko managed) is in a directory that isn't Kuriko's to read.
  if (a.sso === "oidc" || (a.managed && !byKuriko)) {
    warn(`${a.project}'s groups come from ${a.managed ? `${a.managed.name}'s` : "the company's"} sign-in provider, which Kuriko can't list. Use the group names (or IDs) as their sign-in token carries them.`);
    return;
  }
  // An install Kuriko runs: your own gcloud lists your groups, counted against your Kuriko sign-in
  // project (the install's project is Kuriko's, not yours).
  const quota = byKuriko ? (await gcp.signinProjects().catch(() => []))[0] : a.project;
  if (!quota) {
    warn("Couldn't find your Kuriko sign-in project (kuriko-signin-…), which group lookups count against. Find your groups at admin.google.com → Directory → Groups.");
    return;
  }

  step(`Google Groups in ${a.domain}`);
  const all = await spinning("Reading your Workspace's groups", () => workspaceGroups({ project: quota, domain: a.domain }));
  if (!all) {
    warn("Couldn't list your Workspace's groups: your account may not be allowed to. A Workspace admin can, or find them at admin.google.com → Directory → Groups.");
    return;
  }
  const q = opts.search?.toLowerCase();
  const found = q ? all.filter((g) => `${g.email} ${g.name} ${g.description}`.toLowerCase().includes(q)) : all;
  const used = usesOf(dir, a.project);
  const width = Math.max(10, ...found.map((g) => g.email.length));
  for (const g of found) {
    const u = used.get(g.email);
    say(`  ${g.email.padEnd(width)}  ${g.name && g.name.toLowerCase() !== g.email.split("@")[0] ? g.name : ""}${u ? `  ${green(`in ${POLICY_FILE}: ${u.join(", ")}`)}` : ""}`);
  }
  done(q ? `${found.length} of ${all.length} groups match "${opts.search}"` : `${all.length} group${all.length === 1 ? "" : "s"}`);
  // Groups policy.yaml names that the Workspace doesn't have: a typo, or a group since deleted.
  const missing = [...used.keys()].filter((g) => g !== "*" && g.includes("@") && !all.some((x) => x.email === g));
  for (const g of missing) warn(`${POLICY_FILE} names ${groupName(g)}, which isn't a group in ${a.domain} (a typo, or deleted?). Its rules apply to nobody.`);
  say(dim(`\n  Copy an email into ${POLICY_FILE} (roles or access), then: kuriko policy apply`));
}
