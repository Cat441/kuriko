// An admin archiving, restoring, deleting a tool or undoing a delete. The gateway makes the change and checks they're
// an admin; this also checks they loaded Admin → Tools through a fresh IdP check minutes ago, so the
// change is as fresh as an admin page is (as for reviews).
import { checkedRecently } from "@kuriko/db/client";
import { env } from "@/lib/env.ts";
import { gatewayApi } from "@/lib/pass.ts";
import { currentUser, db } from "@/lib/principal.ts";

const TOOL = /^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$/;

export async function POST(request: Request) {
  // Only this site's own pages may ask (the session cookie is also SameSite=Lax).
  if (request.headers.get("origin") !== new URL(env.baseUrl).origin) return Response.json({ error: "forbidden" }, { status: 403 });
  const me = await currentUser();
  if (!me) return Response.json({ error: "signed out" }, { status: 401 });
  const body = (await request.json().catch(() => ({}))) as { tool?: unknown; action?: unknown; confirm?: unknown };
  if (typeof body.tool !== "string" || !TOOL.test(body.tool) || (body.action !== "archive" && body.action !== "restore" && body.action !== "delete" && body.action !== "undelete"))
    return Response.json({ error: "bad request" }, { status: 400 });
  if (!(await checkedRecently(db(), { userId: me.user.id, path: "/admin/tools" })))
    return Response.json({ error: "Open the Tools page again (Kuriko checks with your sign-in provider first), then try again." }, { status: 403 });
  const r = await gatewayApi(me.user, `/tools/${body.tool}/${body.action}`, { method: "POST", body: body.action === "delete" ? { confirm: body.confirm } : {} });
  return Response.json(r.body, { status: r.status });
}
