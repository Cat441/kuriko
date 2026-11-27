// Feature requests and bug reports on a tool: who may do what, and what a valid one looks like.
// Seeing a tool is enough to open, comment on and vote for its issues; the tool's owner (or an admin)
// triages: labels, and closing anyone's issue. Authors can close and reopen their own.
import type { Principal } from "./types.ts";
import { canManage } from "./policy.ts";

export type IssueKind = "feature" | "bug";

/** The labels an issue can carry. The first two come from its kind; triage adds the rest. */
export const ISSUE_LABELS = ["enhancement", "bug", "ui", "data", "permissions", "performance", "question"] as const;
export type IssueLabel = (typeof ISSUE_LABELS)[number];

export const kindLabel = (kind: IssueKind): IssueLabel => (kind === "bug" ? "bug" : "enhancement");

export const ISSUE_LIMITS = { title: 200, body: 20_000 } as const;

/** Who triages: the tool's owner, or an admin. */
export const canTriage = (p: Principal, tool: { ownerEmail: string }) => canManage(p, tool);

/** Closing or reopening: the author, or whoever triages the tool. */
export const canCloseIssue = (p: Principal, tool: { ownerEmail: string }, issue: { author: string }) => issue.author === p.email || canTriage(p, tool);

/** A new issue's title and body, trimmed, or why they won't do. */
export function checkIssue(input: { title?: unknown; body?: unknown }): { title: string; body: string } | { error: string } {
  const title = typeof input.title === "string" ? input.title.trim().replace(/\s+/g, " ") : "";
  const body = typeof input.body === "string" ? input.body.trim() : "";
  if (!title) return { error: "Give it a title." };
  if (title.length > ISSUE_LIMITS.title) return { error: `Titles are at most ${ISSUE_LIMITS.title} characters.` };
  if (body.length > ISSUE_LIMITS.body) return { error: `Descriptions are at most ${ISSUE_LIMITS.body} characters.` };
  return { title, body };
}

/** A comment, trimmed, or why it won't do. */
export function checkComment(body: unknown): { body: string } | { error: string } {
  const b = typeof body === "string" ? body.trim() : "";
  if (!b) return { error: "Write something first." };
  if (b.length > ISSUE_LIMITS.body) return { error: `Comments are at most ${ISSUE_LIMITS.body} characters.` };
  return { body: b };
}

/** Labels as a triager sets them: known ones only, each once, in the usual order. */
export function cleanLabels(labels: unknown): IssueLabel[] | null {
  if (!Array.isArray(labels) || !labels.every((l) => typeof l === "string")) return null;
  if (labels.some((l) => !(ISSUE_LABELS as readonly string[]).includes(l))) return null;
  return ISSUE_LABELS.filter((l) => labels.includes(l));
}
