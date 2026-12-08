// Opening a tool. Every tool has its own address (never this site's, never another tool's), so its
// code can't run where Kuriko's session lives, nor reach another tool. This checks the person's
// session, asks the gateway for the tool's address (made the first time it's asked for), and hands
// that address a short-lived pass for that one tool: a JWT from Kuriko's own signing key, for the
// gateway's /t audience only. It goes by form POST, so it never appears in a URL, browser history or
// request log. The page sends its origin (only), which the gateway requires.
import { getAuth } from "@/lib/auth.ts";
import { env } from "@/lib/env.ts";
import { gatewayApi, signPass, type SessionUser } from "@/lib/pass.ts";
import { db } from "@/lib/principal.ts";
import { refreshTeams } from "@/lib/teams.ts";

/** Long enough to use a tool without interruption; when it lapses, the gateway sends people back here. */
const PASS_TTL_S = 60 * 60;
const TOOL = /^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$/;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const html = (body: string, status = 200) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="strict-origin"><title>Opening a tool · Kuriko</title>
<style>:root{color-scheme:light dark}body{font:15px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px;box-sizing:border-box}</style></head><body>${body}</body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "strict-origin" } },
  );

export async function GET(request: Request, ctx: RouteContext<"/open/[tool]">) {
  const { tool } = await ctx.params;
  if (!TOOL.test(tool)) return new Response("Not a tool", { status: 404 });
  const url = new URL(request.url);
  const asked = url.searchParams.get("to") ?? "";
  const to = asked.startsWith(`/t/${tool}/`) ? asked : `/t/${tool}/`;

  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) {
    // Inside Kuriko's page, this is usually someone still signed in: when a tool's pass lapses, the
    // gateway sends the frame here from the tool's address, another site, and browsers leave the
    // session cookie off such a request. Asking again from this page, Kuriko's own, carries it. Without
    // the fragment: if the address has one (it survives the redirect here), replacing the page with its
    // own full address only moves to the fragment, and asks for nothing.
    if (request.headers.get("sec-fetch-dest") === "iframe") {
      if (request.headers.get("sec-fetch-site") !== "same-origin") return html(`<p>Opening ${esc(tool)}…</p><script>location.replace(location.pathname + location.search)</script>`);
      // Really signed out. Sign-in providers refuse to load in a frame (Google answers 403), so it
      // happens in a tab of its own.
      return html(`<p>Your sign-in ended. <a href="/sign-in?next=${encodeURIComponent(`/tools/${tool}`)}" target="_blank" rel="noopener">Sign in again</a>, then reload this page.</p>`, 401);
    }
    const back = `/open/${tool}?to=${encodeURIComponent(to)}`;
    return Response.redirect(new URL(`/sign-in?next=${encodeURIComponent(back)}`, env.baseUrl), 302);
  }
  const user = session.user as SessionUser;

  // Its teams' members, if they're due a fresh read, so someone just added to one can open it.
  await refreshTeams(db(), { toolId: tool });
  // The gateway decides whether this person can open it, as everywhere else.
  const r = await gatewayApi(user, `/tools/${tool}/origin`, { method: "POST", body: {} });
  const origin = typeof r.body.origin === "string" ? r.body.origin : null;
  if (!r.ok || !origin || !/^https?:\/\/[^/]+$/.test(origin)) {
    return r.status === 404
      ? html(`<p>There's no tool called “${esc(tool)}” that you can open. If someone sent you this link, ask them to share it.</p>`, 404)
      : html(`<p>Kuriko couldn't open ${esc(tool)} just now. Try again in a moment.</p>`, 502);
  }

  const token = await signPass(user, "/t", PASS_TTL_S, tool);
  return html(
    `<form method="post" action="${esc(origin)}/t/_pass"><input type="hidden" name="pass" value="${esc(token)}"><input type="hidden" name="to" value="${esc(to)}"><noscript><button>Open ${esc(tool)}</button></noscript></form>
<p>Opening ${esc(tool)}…</p><script>document.forms[0].submit()</script>`,
  );
}
