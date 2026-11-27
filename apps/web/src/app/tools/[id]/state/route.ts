// The tool page's data, polled while deploys are on their way. Each in-flight deploy is also
// followed through the gateway, which moves it along (events usually have already).
import { gatewayApi } from "@/lib/pass.ts";
import { currentUser } from "@/lib/principal.ts";
import { toolView } from "@/lib/tool-page.ts";

export async function GET(_request: Request, ctx: RouteContext<"/tools/[id]/state">) {
  const { id } = await ctx.params;
  const me = await currentUser();
  if (!me) return Response.json({ error: "signed out" }, { status: 401 });
  let view = await toolView(me.principal, id);
  if (!view) return Response.json({ error: "not found" }, { status: 404 });
  const moving = view.deploys.filter((d) => d.state === "uploading" || d.state === "building" || d.state === "deploying");
  if (moving.length) {
    await Promise.all(moving.map((d) => gatewayApi(me.user, `/tools/${id}/deploys/${d.id}`)));
    view = await toolView(me.principal, id);
  }
  return Response.json(view, { headers: { "cache-control": "no-store" } });
}
