import "server-only";
import { canManage, canSee, resolvePrincipal, withTeams, type Principal } from "@kuriko/access";
import {
  activeTools, allActivity, analyticsSetting, directoryTeams, firstAndLastDays, hereAnywhere, getTool, hereNow, loadPolicy, people, recentAdds, recentIssues, releases, toolActivity, toolFeedback, toolUsers,
} from "@kuriko/db/client";
import { db } from "./principal.ts";
import { addDays, buildUsage, dayOf, teamLabel, type UsageView } from "./usage.ts";
import { buildFleet, type FleetView } from "./usage-across.ts";

/** Whether tools have Analytics pages at all (policy.yaml's analytics isn't off). */
export async function analyticsOn(): Promise<boolean> {
  return (await analyticsSetting(db())) !== "off";
}

/**
 * A tool's usage for this person, or null if they can't see the tool or analytics are off. Its owners
 * and admins see people (unless policy.yaml says teams); everyone else who can open it sees teams.
 */
export async function toolUsage(p: Principal, id: string): Promise<UsageView | null> {
  const sql = db();
  const [tool, setting] = await Promise.all([getTool(sql, id), analyticsSetting(sql)]);
  if (!tool || !canSee(p, tool) || setting === "off") return null;
  const mode = setting === "people" && canManage(p, tool) ? "people" : "teams";
  const now = new Date();
  const since = addDays(dayOf(now), -89);
  const [policy, everyone, activity, users, here, published, adds, issues, feedback] = await Promise.all([
    loadPolicy(sql), people(sql), toolActivity(sql, id, since), toolUsers(sql, id), hereNow(sql, id),
    releases(sql, id, since), mode === "people" ? recentAdds(sql, id) : [], mode === "people" ? recentIssues(sql, id) : [], toolFeedback(sql, id),
  ]);
  const dir = await directoryTeams(sql, everyone.map((x) => x.email));
  const audience: { email: string; name: string; teams: string[] }[] = [];
  const others: Record<string, { name: string; teams: string[] }> = {};
  for (const x of everyone) {
    const who = withTeams(resolvePrincipal({ email: x.email, name: x.name, idpGroups: x.idpGroups }, policy), { checked: dir.checked, memberOf: dir.memberOf.get(x.email.toLowerCase()) ?? [] });
    // A team is an IdP group that policy.yaml gives access to, named as people know it ("Sales team").
    const mine = new Set(x.idpGroups);
    const teams = [...new Set(who.groups.filter((g) => g.id !== "everyone").flatMap((g) => g.idpGroups.filter((i) => mine.has(i))).map(teamLabel))];
    if (canSee(who, tool)) audience.push({ email: x.email, name: x.name, teams });
    else others[x.email] = { name: x.name, teams };
  }
  return buildUsage({
    now, mode, tool: { name: tool.name, visibility: tool.visibility === "org" || tool.shares.length ? "org" : "private", owner: tool.ownerEmail }, audience, others,
    activity, users, here, releases: published, adds, issues, feedback,
  });
}

/**
 * How every tool is used, for Admin → Analytics; null if analytics are off. Only an admin page calls
 * it (after its own check): it names tools and their owners, and counts people, never who used what.
 */
export async function fleetUsage(): Promise<FleetView | null> {
  const sql = db();
  if ((await analyticsSetting(sql)) === "off") return null;
  const now = new Date();
  const [tools, activity, days, everyone, here] = await Promise.all([
    activeTools(sql), allActivity(sql, addDays(dayOf(now), -89)), firstAndLastDays(sql), people(sql), hereAnywhere(sql),
  ]);
  return buildFleet({ now, tools, activity, firstDay: days.firstDay, lastUsed: days.lastUsed, everyone, hereNow: here });
}
