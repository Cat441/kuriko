// Connecting someone's own account to a per-person data source, in the browser:
//
//   POST /connect/start      kuriko-web hands over a short-lived pass (after the person agreed on its
//                            page), with the source to connect; the gateway sends them to approve it
//   GET  /connect/callback   the source sends them back with a code; the gateway exchanges it, encrypts
//                            the token with the install's key, and the window closes
//
// The pass proves who's connecting; a cookie set at start ties the callback to the same browser
// (so nobody can finish a connect someone else started, or slip their account into someone's tools).
import type { IncomingMessage, ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { resolvePrincipal } from "@kuriko/access";
import { brandPage, connectFlow } from "@kuriko/access/brand";
import { getConnector, loadPolicy, recordAudit, type Sql } from "@kuriko/db";
import type { VerifyAccessToken } from "./auth.ts";
import type { Connections } from "./connections.ts";

/**
 * Ties a connect to the browser that started it. Over https it's a __Host- cookie (Secure, Path=/, no
 * Domain), so no page on another host can plant one: otherwise someone could start a connect, plant
 * its state in your browser, and get the account you approve connected to their Kuriko account.
 */
const cookieFor = (secure: boolean) => (secure ? { name: "__Host-kuriko_connect", path: "/" } : { name: "kuriko_connect", path: "/connect" });
const MAX_FORM = 16 * 1024;

export function createConnect(o: { sql: Sql; connections: Connections; verifyPass: VerifyAccessToken; webUrl: string; secure: boolean; log: (m: string) => void }) {
  const webOrigin = new URL(o.webUrl).origin;
  const COOKIE = cookieFor(o.secure);

  return async function handle(req: IncomingMessage, res: ServerResponse, url: URL) {
    res.setHeader("cache-control", "no-store");
    res.setHeader("referrer-policy", "no-referrer");
    if (url.pathname === "/connect/start" && req.method === "POST") {
      // Exactly Kuriko's page, which sends its origin. Not "null" (a sandboxed frame anywhere can send
      // that) and not missing: otherwise someone could post their own pass from your browser, and the
      // account you approve at the source would end up connected to their Kuriko account.
      if (req.headers.origin !== webOrigin) return page(res, 403, "Not allowed", "Connecting starts from Kuriko's own page.");
      const form = new URLSearchParams(await readBody(req));
      let claims;
      try {
        claims = await o.verifyPass(form.get("pass") ?? "");
      } catch {
        return page(res, 401, "Sign in again", "That link has expired. Go back to the tool and try again.");
      }
      const p = resolvePrincipal(claims, await loadPolicy(o.sql));
      const c = await getConnector(o.sql, form.get("connector") ?? "");
      if (!c || c.credentialMode !== "delegated") return page(res, 404, "Nothing to connect", "That data source doesn't exist, or isn't one you connect yourself.");
      // Connecting only makes sense for people the policy lets use the source at all.
      if (!p.groups.some((g) => g.grants.some((x) => x.connector === c.id))) {
        await recordAudit(o.sql, { actor: p.email, action: "connect", target: c.id, result: "denied", detail: "no grant" });
        return page(res, 403, "Not for you yet", `None of your groups may use ${c.name}. Ask a Kuriko admin.`, undefined, c);
      }
      const { state, url: to } = await o.connections.start(c, p.email);
      res.setHeader("set-cookie", `${COOKIE.name}=${state}; Path=${COOKIE.path}; Max-Age=600; HttpOnly; SameSite=Lax${o.secure ? "; Secure" : ""}`);
      // Not a redirect: the connect page's form-action (its CSP) covers redirects after a form post,
      // so the browser wouldn't follow one to the provider. A page that moves on is a new navigation.
      return go(res, to);
    }

    if (url.pathname === "/connect/callback" && req.method === "GET") {
      const clear = `${COOKIE.name}=; Path=${COOKIE.path}; Max-Age=0; HttpOnly; SameSite=Lax${o.secure ? "; Secure" : ""}`;
      res.setHeader("set-cookie", clear);
      const state = url.searchParams.get("state") ?? "";
      const cookie = new RegExp(`(?:^|;\\s*)${COOKIE.name}=([^;]+)`).exec(req.headers.cookie ?? "")?.[1] ?? "";
      const same = state.length > 0 && cookie.length === state.length && timingSafeEqual(Buffer.from(cookie), Buffer.from(state));
      if (!same) return page(res, 400, "Start again", "This didn't come from a connect you started in this browser. Go back to the tool and connect from there.");
      if (url.searchParams.get("error")) {
        await o.connections.finish(state, "", async () => null).catch(() => {}); // use the state up
        return page(res, 200, "Not connected", "Nothing was connected. You can close this window.", { connected: false });
      }
      try {
        const r = await o.connections.finish(state, url.searchParams.get("code") ?? "", (id) => getConnector(o.sql, id));
        const as = [r.account && `as ${r.account}`, r.workspace && `in ${r.workspace}`].filter(Boolean).join(" ");
        await recordAudit(o.sql, { actor: r.email, action: "connect", target: r.connector.id, result: "allowed", detail: as || undefined });
        return page(res, 200, `${r.connector.name} connected`, `Tools you use can now see what you can see in ${r.connector.name}${as ? ` (${as})` : ""}. You can close this window.`, {
          connected: true,
          connector: r.connector.id,
        }, r.connector);
      } catch (e) {
        o.log(`[connect] ${e instanceof Error ? e.message : e}`);
        return page(res, 400, "Not connected", e instanceof Error ? e.message : "Something went wrong. Try again from the tool.");
      }
    }
    return page(res, 404, "Nothing here", "That isn't a Kuriko address.");
  };
}

async function readBody(req: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_FORM) break;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** A page that sends the browser on to `to` (with a link, in case it doesn't). */
function go(res: ServerResponse, to: string) {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  });
  // The refresh goes in the head (brandPage has no slot for it), right after <head>.
  const html = brandPage({ title: "Connecting", body: `<h1>Taking you to approve Kuriko…</h1><p class="lead"><a href="${esc(to)}">Continue</a> if nothing happens.</p>` });
  res.end(html.replace("<head>", `<head><meta http-equiv="refresh" content="0;url=${esc(to)}">`));
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * A page in Kuriko's style. When it ends a connect, it tells the tool that opened it and closes. The
 * tool is on its own address, so the message goes to any origin: it says only whether it worked and
 * which source, and the SDK accepts it only from this window, on the gateway's own address.
 */
function page(
  res: ServerResponse,
  status: number,
  title: string,
  text: string,
  done?: { connected: boolean; connector?: string },
  source?: { id: string; name: string; kind: string; config: Record<string, unknown> },
) {
  const notify = done
    ? `<script>try{if(window.opener){window.opener.postMessage(${JSON.stringify({ kuriko: "connect", ...done })},"*");setTimeout(()=>window.close(),1200)}}catch(e){}</script>`
    : "";
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'",
  });
  res.end(
    brandPage({
      title,
      flow: source
        ? connectFlow(
            { id: source.id, name: source.name, kind: source.kind, baseUrl: typeof source.config.base_url === "string" ? source.config.base_url : undefined },
            done?.connected ? "connected" : "failed",
          )
        : undefined,
      body: `<h1>${esc(title)}</h1><p class="lead">${esc(text)}</p>`,
      script: notify,
    }),
  );
}
