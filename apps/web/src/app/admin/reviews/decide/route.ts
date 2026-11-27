// An admin approving or turning down a review (security review S7). The gateway makes the change
// and checks they're an admin; this also checks they loaded the Reviews page through a fresh IdP
// check minutes ago, so a decision is as fresh as an admin page is.
import { checkedRecently } from "@kuriko/db/client";
import { env } from "@/lib/env.ts";
import { gatewayApi } from "@/lib/pass.ts";
import { currentUser, db } from "@/lib/principal.ts";

const TOOL = /^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$/;
const REVIEW = /^r-[0-9a-f]{10}$/;

export async function POST(request: Request) {
  // Only this site's own pages may ask (the session cookie is also SameSite=Lax).
  if (request.headers.get("origin") !== new URL(env.baseUrl).origin) return Response.json({ error: "forbidden" }, { status: 403 });
  const me = await currentUser();
  if (!me) return Response.json({ error: "signed out" }, { status: 401 });
  const body = (await request.json().catch(() => ({}))) as { tool?: unknown; review?: unknown; decision?: unknown; note?: unknown };
  if (typeof body.tool !== "string" || !TOOL.test(body.tool) || typeof body.review !== "string" || !REVIEW.test(body.review) || (body.decision !== "approve" && body.decision !== "reject"))
    return Response.json({ error: "bad request" }, { status: 400 });
  if (!(await checkedRecently(db(), { userId: me.user.id, path: "/admin/reviews" })))
    return Response.json({ error: "Open the Reviews page again (Kuriko checks with your sign-in provider first), then decide." }, { status: 403 });
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 2000) : undefined;
  const r = await gatewayApi(me.user, `/tools/${body.tool}/reviews/${body.review}`, { method: "POST", body: { decision: body.decision, note } });
  return Response.json(r.body, { status: r.status });
}
