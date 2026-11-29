// An admin saving every record a tool keeps, as JSON, before it's removed. The gateway reads them and
// checks they're an admin; this also checks they loaded Admin → Tools through a fresh IdP check.
import { checkedRecently } from "@kuriko/db/client";
import { gatewayApi } from "@/lib/pass.ts";
import { currentUser, db } from "@/lib/principal.ts";

const TOOL = /^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$/;

export async function GET(request: Request) {
  const me = await currentUser();
  if (!me) return Response.json({ error: "signed out" }, { status: 401 });
  const tool = new URL(request.url).searchParams.get("tool") ?? "";
  if (!TOOL.test(tool)) return Response.json({ error: "bad request" }, { status: 400 });
  if (!(await checkedRecently(db(), { userId: me.user.id, path: "/admin/tools" })))
    return Response.json({ error: "Open the Tools page again (Kuriko checks with your sign-in provider first), then export." }, { status: 403 });
  const r = await gatewayApi(me.user, `/tools/${tool}/export`);
  if (!r.ok) return Response.json(r.body, { status: r.status });
  const day = new Date().toISOString().slice(0, 10);
  return new Response(JSON.stringify(r.body, null, 2), {
    headers: {
      "content-type": "application/json",
      "content-disposition": `attachment; filename="${tool}-records-${day}.json"`,
      "cache-control": "no-store",
    },
  });
}
