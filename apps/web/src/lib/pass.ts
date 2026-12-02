import "server-only";
import { getAuth } from "./auth.ts";
import { env } from "./env.ts";
import { isGatewayPath } from "./gateway-path.ts";

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  idpGroups?: string[] | string | null;
}

/**
 * A short-lived token that says "this person, signed in to Kuriko", for one of the gateway's
 * audiences: /t (opening a tool in a browser), /api (kuriko-web acting for them) or /connect.
 * A /t pass also names the one tool it opens. Signed with Kuriko's own key, the same one the
 * gateway already trusts for MCP.
 */
export async function signPass(user: SessionUser, audience: "/t" | "/api" | "/connect", ttlSeconds: number, tool?: string) {
  const groups = typeof user.idpGroups === "string" ? JSON.parse(user.idpGroups) : (user.idpGroups ?? []);
  const now = Math.floor(Date.now() / 1000);
  const { token } = await getAuth().api.signJWT({
    body: {
      payload: {
        iss: `${env.baseUrl}/api/auth`,
        aud: `${env.gatewayUrl}${audience}`,
        sub: user.id,
        email: user.email,
        name: user.name,
        [env.idp.groupsClaim]: groups,
        ...(tool ? { kuriko_tool: tool } : {}),
        iat: now,
        exp: now + ttlSeconds,
      },
    },
  });
  return token;
}

/** Calls the gateway's API as this person. A path that isn't one of its tools' is the same answer as a missing tool. */
export async function gatewayApi(user: SessionUser, path: string, init: { method?: "GET" | "POST"; body?: unknown } = {}) {
  if (!isGatewayPath(path)) return { ok: false, status: 404, body: { error: "not found" } as Record<string, unknown> };
  const res = await fetch(`${env.gatewayUrl}/api${path}`, {
    method: init.method ?? "GET",
    headers: { authorization: `Bearer ${await signPass(user, "/api", 60)}`, ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    cache: "no-store",
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, status: res.status, body };
}
