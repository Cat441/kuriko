// A deploy's build log, read by the gateway from the install's build-logs bucket.
import { gatewayApi } from "@/lib/pass.ts";
import { currentUser } from "@/lib/principal.ts";

export async function GET(_request: Request, ctx: RouteContext<"/tools/[id]/log/[deploy]">) {
  const { id, deploy } = await ctx.params;
  if (!/^d-[0-9a-f]{10}$/.test(deploy)) return Response.json({ error: "not found" }, { status: 404 });
  const me = await currentUser();
  if (!me) return Response.json({ error: "signed out" }, { status: 401 });
  const r = await gatewayApi(me.user, `/tools/${id}/deploys/${deploy}/log`);
  return Response.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });
}
