// One issue: read it (GET, which also marks it read), or act on it (POST): comment, close, reopen,
// vote, or set labels. Who may do which is checked here, as the person in the session.
import { canCloseIssue, canTriage, checkComment, cleanLabels } from "@kuriko/access";
import { addIssueEvent, getIssue, setIssueLabels, setIssueVote } from "@kuriko/db/client";
import { env } from "@/lib/env.ts";
import { issueDetail, issueTool } from "@/lib/issues.ts";
import { currentUser, db } from "@/lib/principal.ts";

const parse = (n: string) => (/^[1-9][0-9]{0,8}$/.test(n) ? Number(n) : null);
const notFound = () => Response.json({ error: "not found" }, { status: 404 });

export async function GET(_request: Request, ctx: RouteContext<"/tools/[id]/issues/[number]">) {
  const me = await currentUser();
  if (!me) return Response.json({ error: "signed out" }, { status: 401 });
  const { id, number } = await ctx.params;
  const n = parse(number);
  const tool = n && (await issueTool(me.principal, id));
  if (!n || !tool) return notFound();
  const view = await issueDetail(me.principal, tool, n);
  return view ? Response.json(view, { headers: { "cache-control": "no-store" } }) : notFound();
}

export async function POST(request: Request, ctx: RouteContext<"/tools/[id]/issues/[number]">) {
  if (request.headers.get("origin") !== new URL(env.baseUrl).origin) return Response.json({ error: "forbidden" }, { status: 403 });
  const me = await currentUser();
  if (!me) return Response.json({ error: "signed out" }, { status: 401 });
  const p = me.principal;
  const { id, number } = await ctx.params;
  const n = parse(number);
  const tool = n && (await issueTool(p, id));
  if (!n || !tool) return notFound();
  const issue = await getIssue(db(), tool.id, n, p.email);
  if (!issue) return notFound();
  const body = (await request.json().catch(() => ({}))) as { action?: unknown; body?: unknown; voted?: unknown; labels?: unknown };
  const forbidden = (why: string) => Response.json({ error: why }, { status: 403 });

  switch (body.action) {
    case "comment": {
      const c = checkComment(body.body);
      if ("error" in c) return Response.json(c, { status: 400 });
      await addIssueEvent(db(), tool.id, n, { kind: "comment", author: p.email, body: c.body });
      break;
    }
    case "close":
    case "reopen":
      if (!canCloseIssue(p, tool, issue)) return forbidden("Only its author or the tool's owner can do that.");
      await addIssueEvent(db(), tool.id, n, { kind: body.action === "close" ? "closed" : "reopened", author: p.email });
      break;
    case "vote":
      if (typeof body.voted !== "boolean") return Response.json({ error: "voted is true or false" }, { status: 400 });
      await setIssueVote(db(), tool.id, n, p.email, body.voted);
      break;
    case "labels": {
      if (!canTriage(p, tool)) return forbidden("Only the tool's owner can change labels.");
      const labels = cleanLabels(body.labels);
      if (!labels) return Response.json({ error: "unknown label" }, { status: 400 });
      await setIssueLabels(db(), tool.id, n, labels);
      break;
    }
    default:
      return Response.json({ error: "unknown action" }, { status: 400 });
  }
  return Response.json(await issueDetail(p, tool, n), { headers: { "cache-control": "no-store" } });
}
