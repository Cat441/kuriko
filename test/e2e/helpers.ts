import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { resumeAuthorizeUrl } from "../../apps/web/src/lib/oauth-resume.ts";

export const WEB = process.env.KURIKO_WEB_URL ?? "http://localhost:3000";
export const KC = "http://localhost:8080";

/** Minimal per-origin cookie jar, enough to carry state through redirects like a browser. */
export class Jar {
  #c = new Map<string, Map<string, string>>();
  store(url: string, res: Response) {
    const host = new URL(url).host;
    const jar = this.#c.get(host) ?? new Map();
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const i = pair!.indexOf("=");
      const name = pair!.slice(0, i).trim();
      const value = pair!.slice(i + 1).trim();
      if (/max-age=0/i.test(line) || value === "") jar.delete(name);
      else jar.set(name, value);
    }
    this.#c.set(host, jar);
  }
  header(url: string) {
    return [...(this.#c.get(new URL(url).host) ?? new Map())].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  async fetch(url: string, init: RequestInit = {}) {
    // Page loads look like browser navigations; servers answer those with redirects rather than JSON.
    const nav: Record<string, string> = !init.method || init.method === "GET" ? { accept: "text/html,application/xhtml+xml", "sec-fetch-mode": "navigate" } : {};
    const res = await fetch(url, { ...init, redirect: "manual", headers: { ...nav, ...(init.headers as Record<string, string>), cookie: this.header(url) } });
    this.store(url, res);
    return res;
  }
  /**
   * Where this response sends the browser next, if anywhere. Node's fetch always identifies as a
   * script (`sec-fetch-mode: cors`, which can't be overridden), so Better Auth answers some
   * navigations with `{ redirect: true, url }` JSON instead of a 302. A real browser gets the 302.
   */
  async #next(res: Response, url: string) {
    if (res.status >= 300 && res.status < 400) return new URL(res.headers.get("location")!, url).toString();
    if (res.status === 200 && res.headers.get("content-type")?.includes("application/json")) {
      const body = (await res.clone().json().catch(() => null)) as { redirect?: boolean; url?: string } | null;
      if (body?.redirect && body.url) return new URL(body.url, url).toString();
    }
    return null;
  }

  /** Follow redirects until a non-redirect response, or until `stop` matches the next URL. */
  async follow(url: string, init: RequestInit = {}, stop?: (next: string) => boolean) {
    let res = await this.fetch(url, init);
    for (let i = 0; i < 15; i++) {
      const next = await this.#next(res, url);
      if (!next) break;
      if (stop?.(next)) return { res, url: next, stopped: true };
      url = next;
      res = await this.fetch(url);
    }
    return { res, url, stopped: false };
  }
}

/** From the Kuriko SSO start URL through Keycloak's login form, back to Kuriko. */
export async function ssoSignIn(jar: Jar, opts: { username: string; password?: string; callbackURL?: string; stop?: (next: string) => boolean }) {
  const start = await jar.fetch(`${WEB}/api/auth/sign-in/sso`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: WEB },
    body: JSON.stringify({ providerId: "idp", callbackURL: opts.callbackURL ?? "/" }),
  });
  assert.equal(start.status, 200, await start.clone().text());
  const { url } = (await start.json()) as { url: string };
  assert.ok(url.startsWith(`${KC}/realms/kuriko/`), `expected a redirect to Keycloak, got ${url}`);

  const login = await jar.follow(url);
  const action = /<form[^>]+id="kc-form-login"[^>]+action="([^"]+)"/.exec(await login.res.text())?.[1];
  assert.ok(action, "no Keycloak login form");
  return jar.follow(
    action.replaceAll("&amp;", "&"),
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username: opts.username, password: opts.password ?? "password", credentialId: "" }),
    },
    opts.stop,
  );
}

export async function kcAdmin() {
  const r = await fetch(`${KC}/realms/master/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "password", client_id: "admin-cli", username: "admin", password: "admin" }),
  });
  const { access_token } = (await r.json()) as { access_token: string };
  const api = (path: string, init: RequestInit = {}) =>
    fetch(`${KC}/admin/realms/kuriko${path}`, { ...init, headers: { authorization: `Bearer ${access_token}`, "content-type": "application/json" } });
  const id = async (kind: "users" | "groups", q: string) =>
    ((await (await api(`/${kind}?${kind === "users" ? "username" : "search"}=${q}&exact=true`)).json()) as { id: string }[])[0]!.id;
  return { api, id };
}

export const CLAUDE_CODE = "https://claude.ai/oauth/claude-code-client-metadata";
const REDIRECT = "http://127.0.0.1:47123/callback";

const b64url = (b: Buffer) => b.toString("base64url");

export type Tokens = { access_token: string; refresh_token?: string };
export type SignInResult =
  | { tokens: Tokens; tokenEndpoint: string; error?: undefined }
  | { error: { status: number; body: string; url: string }; tokens?: undefined; tokenEndpoint?: undefined };

/**
 * Everything Claude Code does to get a token for `username` from the gateway at `gatewayUrl`:
 * discover its authorization server, OAuth with PKCE and a CIMD client id, SSO at Keycloak, consent.
 */
export async function claudeCodeSignIn(gatewayUrl: string, username: string, clientId = CLAUDE_CODE): Promise<SignInResult> {
  const RESOURCE = `${gatewayUrl}/mcp`;
  const ISSUER = `${WEB}/api/auth`;
  // 1. Unauthenticated call -> 401 with where to find the authorization server.
  const challenge = await fetch(`${gatewayUrl}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(challenge.status, 401);
  const prmUrl = /resource_metadata="([^"]+)"/.exec(challenge.headers.get("www-authenticate") ?? "")?.[1];
  assert.ok(prmUrl);
  const prm = (await (await fetch(prmUrl)).json()) as { resource: string; authorization_servers: string[] };
  assert.equal(prm.resource, RESOURCE);
  const issuer = prm.authorization_servers[0]!;
  assert.equal(issuer, ISSUER);

  // 2. RFC 8414 discovery for an issuer with a path.
  const { origin, pathname } = new URL(issuer);
  const as = (await (await fetch(`${origin}/.well-known/oauth-authorization-server${pathname}`)).json()) as {
    authorization_endpoint: string;
    token_endpoint: string;
    client_id_metadata_document_supported?: boolean;
  };
  assert.equal(as.client_id_metadata_document_supported, true);

  // 3. Authorization request with PKCE and the CIMD client id.
  const verifier = b64url(randomBytes(32));
  const state = b64url(randomBytes(12));
  const authorize = new URL(as.authorization_endpoint);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: b64url(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
    state,
    resource: RESOURCE,
    scope: "openid profile email offline_access",
  }))
    authorize.searchParams.set(k, v);

  const jar = new Jar();
  const toClient = (u: string) => u.startsWith(REDIRECT);
  const first = await jar.follow(authorize.toString(), {}, (u) => toClient(u) || new URL(u).pathname === "/sign-in");
  if (!first.stopped) return { error: { status: first.res.status, body: await first.res.text(), url: first.url } };
  assert.equal(new URL(first.url).pathname, "/sign-in", "an unauthenticated browser should be sent to sign in");

  // 4. What the sign-in page does: SSO, then resume the authorization.
  const callbackURL = resumeAuthorizeUrl(new URL(first.url).search);
  assert.ok(callbackURL);
  let landed = await ssoSignIn(jar, { username, callbackURL, stop: (u) => toClient(u) || new URL(u).pathname === "/consent" });
  assert.ok(landed.stopped, `expected consent or the client redirect, ended at ${landed.url}`);

  // 5. What the consent page does: accept, with the signed request from its URL.
  let redirect = landed.url;
  if (new URL(landed.url).pathname === "/consent") {
    const res = await jar.fetch(`${WEB}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: WEB },
      body: JSON.stringify({ accept: true, oauth_query: new URL(landed.url).search.slice(1) }),
    });
    const body = (await res.json()) as { url?: string; redirectURI?: string; redirect_uri?: string };
    redirect = body.url ?? body.redirectURI ?? body.redirect_uri ?? res.headers.get("location") ?? "";
    assert.ok(toClient(redirect), `consent should return to the client, got ${res.status} ${JSON.stringify(body)}`);
  }
  const cb = new URL(redirect);
  assert.equal(cb.searchParams.get("state"), state);
  const code = cb.searchParams.get("code");
  assert.ok(code, `no code in ${redirect}`);

  // 6. Code -> tokens (public client: no secret, PKCE verifier instead).
  const tok = await fetch(as.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: RESOURCE }),
  });
  const tokens = (await tok.json()) as { access_token?: string; refresh_token?: string; error?: string };
  assert.equal(tok.status, 200, JSON.stringify(tokens));
  return { tokens: tokens as Tokens, tokenEndpoint: as.token_endpoint };
}

/** An MCP client signed in with `accessToken`; `call` runs a tool and parses its JSON answer. */
export async function mcpClient(gatewayUrl: string, accessToken: string) {
  const client = new Client({ name: "claude-code-sim", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${gatewayUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${accessToken}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const text = r.content[0]!.text;
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {}
    return { error: !!r.isError, body: body as any };
  };
  return { client, call };
}
