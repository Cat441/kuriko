import { test } from "node:test";
import assert from "node:assert/strict";
import type { Connector } from "@kuriko/db";
import { apiOAuth, OAuthRejected } from "./connections.ts";

const capture = (answer: Response) => {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => (calls.push({ url, init }), answer.clone())) as unknown as typeof fetch;
  return { calls, f };
};

test("a described provider: extra authorize settings, the client secret as HTTP Basic, the account from deep in the answer", async () => {
  const { calls, f } = capture(Response.json({ access_token: "tok_x", refresh_token: "r", expires_in: 3600, owner: { user: { person: { email: "ana@acme.com" } } } }));
  const crm: Connector = {
    id: "crm-mine", name: "CRM", kind: "api", credentialMode: "delegated", secretRef: "projects/acme-1/secrets/crm-oauth",
    config: {
      base_url: "https://api.crm.example", resources: { notes: { path: "/notes" } },
      oauth: { authorize_url: "https://crm.example/oauth/authorize", token_url: "https://api.crm.example/oauth/token", client_id: "cid", authorize_params: { owner: "user" }, client_auth: "basic", account: "owner.user.person.email" },
    },
  };
  const p = apiOAuth(crm, f);
  const url = new URL(p.authorizeUrl({ clientId: "cid", redirectUri: "https://gw/connect/callback", state: "st" }));
  assert.equal(url.origin + url.pathname, "https://crm.example/oauth/authorize");
  assert.deepEqual(Object.fromEntries(url.searchParams), { owner: "user", client_id: "cid", response_type: "code", redirect_uri: "https://gw/connect/callback", state: "st" });

  const t = await p.token({ clientId: "cid", clientSecret: "sec", redirectUri: "https://gw/connect/callback", code: "c1" });
  assert.equal(t.access_token, "tok_x");
  assert.equal(t.account, "ana@acme.com");
  assert.ok(t.expires_at! > Date.now());
  const h = calls[0]!.init.headers as Record<string, string>;
  assert.equal(h.authorization, `Basic ${Buffer.from("cid:sec").toString("base64")}`);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(String(calls[0]!.init.body))), { grant_type: "authorization_code", code: "c1", redirect_uri: "https://gw/connect/callback" });
});

const hubspot: Connector = {
  id: "hubspot-mine", name: "HubSpot", kind: "api", credentialMode: "delegated", secretRef: "projects/acme-1/secrets/hubspot-oauth",
  config: {
    base_url: "https://api.hubapi.com",
    resources: { contacts: { path: "/crm/v3/objects/contacts", rows: "results" } },
    oauth: {
      authorize_url: "https://app.hubspot.com/oauth/authorize", token_url: "https://api.hubapi.com/oauth/v1/token", client_id: "hs-client",
      scopes: ["crm.objects.contacts.read", "oauth"], authorize_params: { optional_scope: "x" }, account: "user",
    },
  },
};

test("an api source's sign-in comes from policy.yaml: the standard flow, scopes, a form body with the client secret", async () => {
  const { calls, f } = capture(Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 1800, user: "ana@acme.com" }));
  const p = apiOAuth(hubspot, f);
  const url = new URL(p.authorizeUrl({ clientId: "hs-client", redirectUri: "https://gw/connect/callback", state: "st" }));
  assert.equal(url.searchParams.get("scope"), "crm.objects.contacts.read oauth");
  assert.equal(url.searchParams.get("optional_scope"), "x");
  assert.equal(url.searchParams.get("response_type"), "code");

  const t = await p.token({ clientId: "hs-client", clientSecret: "sec", redirectUri: "https://gw/connect/callback", refreshToken: "r0" });
  assert.equal(t.account, "ana@acme.com");
  assert.equal(calls[0]!.url, "https://api.hubapi.com/oauth/v1/token");
  assert.equal((calls[0]!.init.headers as Record<string, string>)["content-type"], "application/x-www-form-urlencoded");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(String(calls[0]!.init.body))), {
    grant_type: "refresh_token", refresh_token: "r0", client_id: "hs-client", client_secret: "sec",
  });
  assert.equal(calls[0]!.init.redirect, "manual");
});

test("a refused code or refresh token means connecting again; anything else is worth retrying", async () => {
  const p = (r: Response) => apiOAuth(hubspot, capture(r).f).token({ clientId: "c", clientSecret: "s", redirectUri: "r", code: "x" });
  await assert.rejects(p(Response.json({ error: "invalid_grant", error_description: "expired" }, { status: 400 })), (e) => e instanceof OAuthRejected && /HubSpot didn't accept the connection: expired/.test(e.message));
  await assert.rejects(p(Response.json({}, { status: 503 })), (e) => !(e instanceof OAuthRejected));
});
