import "server-only";
import { canCloseIssue, canSee, canTriage, type IssueKind, type Principal } from "@kuriko/access";
import { getIssue, getTool, listIssues, markIssueRead, people, unreadIssues, type IssueSummary, type Tool } from "@kuriko/db/client";
import { db } from "./principal.ts";

// A tool's feature requests and bug reports as its page shows them. Anyone who can see the tool can
// read them; what each person may change is worked out here and sent along, so the page only shows
// what will work (the routes check again).

export interface IssueRow extends Omit<IssueSummary, "createdAt" | "updatedAt"> {
  createdAt: string;
  updatedAt: string;
}

export interface IssueDetail extends IssueRow {
  body: string;
  events: { id: number; kind: "comment" | "closed" | "reopened"; author: string; body: string | null; at: string }[];
  canClose: boolean;
}

export interface IssueList {
  kind: IssueKind;
  issues: IssueRow[];
  /** Names for the emails shown, from Kuriko's sign-ins. */
  names: Record<string, string>;
  /** Owner or admin: labels anything, closes anything, and gets unread badges. */
  triage: boolean;
  unread: Record<IssueKind, number> | null;
}

export const isKind = (k: unknown): k is IssueKind => k === "feature" || k === "bug";

/** The tool, if this person can see it (the same answer as missing otherwise). */
export async function issueTool(p: Principal, id: string): Promise<Tool | null> {
  const tool = await getTool(db(), id);
  return tool && canSee(p, tool) ? tool : null;
}

async function names(emails: string[]) {
  const unique = [...new Set(emails)];
  const found = unique.length ? await people(db(), unique) : [];
  return Object.fromEntries(found.map((x) => [x.email, x.name]));
}

const row = (i: IssueSummary): IssueRow => ({ ...i, createdAt: i.createdAt.toISOString(), updatedAt: i.updatedAt.toISOString() });

/** Badges for the sidebar: only for those who triage. */
export async function issueBadges(p: Principal, tool: Tool) {
  return canTriage(p, tool) ? unreadIssues(db(), tool.id, p.email) : null;
}

export async function issueList(p: Principal, tool: Tool, kind: IssueKind): Promise<IssueList> {
  const triage = canTriage(p, tool);
  const [issues, unread] = await Promise.all([listIssues(db(), tool.id, kind, p.email), issueBadges(p, tool)]);
  return {
    kind,
    issues: issues.map((i) => ({ ...row(i), unread: triage && i.unread })),
    names: await names(issues.map((i) => i.author)),
    triage,
    unread,
  };
}

/** One issue, read by this person as they look at it. */
export async function issueDetail(p: Principal, tool: Tool, number: number): Promise<{ issue: IssueDetail; names: Record<string, string>; triage: boolean } | null> {
  const i = await getIssue(db(), tool.id, number, p.email);
  if (!i) return null;
  if (i.unread) await markIssueRead(db(), tool.id, number, p.email);
  const issue: IssueDetail = {
    ...row(i),
    unread: false,
    body: i.body,
    events: i.events.map((e) => ({ ...e, at: e.at.toISOString() })),
    canClose: canCloseIssue(p, tool, i),
  };
  return { issue, names: await names([i.author, tool.ownerEmail, ...i.events.map((e) => e.author)]), triage: canTriage(p, tool) };
}
