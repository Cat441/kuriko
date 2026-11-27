// Connecting your own account to a per-person data source (e.g. your HubSpot). A tool opens this in a
// small window when it needs it. The person sees what they're agreeing to and clicks Connect; that
// hands the gateway a short-lived pass by form POST (never in a URL; the page sends its origin, which
// the gateway requires, and nothing more of its address), and the gateway runs the
// source's own approval screen. Tokens never pass through here.
import { apiConfig } from "@kuriko/access";
import { brandPage, connectFlow, escapeHtml, pageIcons } from "@kuriko/access/brand";
import { getAuth, getPool } from "@/lib/auth.ts";
import { env } from "@/lib/env.ts";
import { signPass, type SessionUser } from "@/lib/pass.ts";

const CONNECTOR = /^[a-z][a-z0-9-]{1,30}$/;
const PASS_TTL_S = 10 * 60;

export async function GET(request: Request, ctx: RouteContext<"/connect/[connector]">) {
  const { connector } = await ctx.params;
  if (!CONNECTOR.test(connector)) return new Response("Not a data source", { status: 404 });
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return Response.redirect(new URL(`/sign-in?next=${encodeURIComponent(`/connect/${connector}`)}`, env.baseUrl), 302);

  const { rows } = await getPool().query<{ name: string; kind: string; config: Record<string, unknown> }>(
    `select name, kind, config from connectors where id = $1 and credential_mode = 'delegated'`,
    [connector],
  );
  const c = rows[0];
  const esc = escapeHtml;
  const csp = `default-src 'none'; style-src 'unsafe-inline'; form-action ${new URL(env.gatewayUrl).origin}; frame-ancestors 'none'`;
  const send = (html: string, status = 200) =>
    new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "strict-origin", "content-security-policy": csp } });
  if (!c)
    return send(
      brandPage({ title: "Nothing to connect", body: `<h1>Nothing to connect</h1><p class="lead">There's no per-person data source called ${esc(connector)}.</p>` }),
      404,
    );

  const user = session.user as SessionUser;
  const token = await signPass(user, "/connect", PASS_TTL_S);
  const name = esc(c.name);
  const writes = Object.values(apiConfig(c.config ?? {}).resources ?? {}).some((r) => r.add);
  const { check, lock, unplug } = pageIcons;
  return send(
    brandPage({
      title: `Connect ${c.name}`,
      flow: connectFlow({ id: connector, name: c.name, kind: c.kind, baseUrl: typeof c.config?.base_url === "string" ? c.config.base_url : undefined }, "connect"),
      body: `<h1>Connect your ${name} account</h1>
<p class="lead">Tools you use on Kuriko will be able to ${writes ? "read and add to" : "read"} ${name} as you, seeing only what your own account can see.</p>
<ul>
<li>${check}<span>${name} asks you next to <b>approve Kuriko</b>.</span></li>
<li>${lock}<span><b>Only your tools</b> can use your connection. Nobody else's can.</span></li>
<li>${unplug}<span>Disconnect any time: ask Claude to disconnect it, or remove Kuriko in ${name}'s settings.</span></li>
</ul>
<form method="post" action="${esc(env.gatewayUrl)}/connect/start"><input type="hidden" name="pass" value="${esc(token)}"><input type="hidden" name="connector" value="${esc(connector)}"><button>Connect ${name}</button></form>
<p class="who">Signed in to Kuriko as ${esc(user.email)}</p>`,
    }),
  );
}
