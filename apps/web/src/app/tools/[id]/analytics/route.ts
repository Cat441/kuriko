// A tool's usage, polled by its Analytics page so it stays live.
import { currentUser } from "@/lib/principal.ts";
import { toolUsage } from "@/lib/analytics.ts";

export async function GET(_request: Request, ctx: RouteContext<"/tools/[id]/analytics">) {
  const { id } = await ctx.params;
  const me = await currentUser();
  if (!me) return Response.json({ error: "signed out" }, { status: 401 });
  const view = await toolUsage(me.principal, id);
  if (!view) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json(view, { headers: { "cache-control": "no-store" } });
}
