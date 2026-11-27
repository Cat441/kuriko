// Needs the local IdP: `npm run dev:up`, then `npm run test:integration`.
import { before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, verify, type JsonWebKey } from "node:crypto";
import { authorize, resolvePrincipal, type AccessGroup, type Claims, type PolicyConfig } from "@kuriko/access";

const ISSUER = process.env.KURIKO_TEST_IDP ?? "http://localhost:8080/realms/kuriko";
const CLIENT = { id: "kuriko-local", secret: "local-dev-only-secret" };

const groups: AccessGroup[] = [
  { id: "sales", name: "data:sales:write", idpGroups: ["sales-team"], grants: [{ connector: "hubspot", resources: ["deals"], access: "write" }] },
  { id: "support", name: "data:support:read", idpGroups: ["support-team"], grants: [{ connector: "db", resources: ["tickets"], access: "read" }] },
];
const policy: PolicyConfig = {
  groups,
  roleRules: [
    { idpGroup: "kuriko-builders", role: "Builder" },
    { idpGroup: "kuriko-admins", role: "Admin" },
  ],
};

async function waitForIdp() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${ISSUER}/.well-known/openid-configuration`);
      if (r.ok) return (await r.json()) as { token_endpoint: string; jwks_uri: string; issuer: string };
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Local IdP not reachable at ${ISSUER}. Run \`npm run dev:up\` first.`);
}

const b64url = (s: string) => Buffer.from(s, "base64url");

/** Verifies an RS256 JWT against the IdP's published keys, then checks issuer, audience and expiry. */
async function verifyIdToken(jwt: string, cfg: { jwks_uri: string; issuer: string }) {
  const [h, p, s] = jwt.split(".");
  assert.ok(h && p && s, "malformed JWT");
  const header = JSON.parse(b64url(h).toString()) as { kid: string; alg: string };
  assert.equal(header.alg, "RS256");
  const { keys } = (await (await fetch(cfg.jwks_uri)).json()) as { keys: (JsonWebKey & { kid: string })[] };
  const jwk = keys.find((k) => k.kid === header.kid);
  assert.ok(jwk, "signing key not published by the IdP");
  const ok = verify("RSA-SHA256", Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: "jwk" }), b64url(s));
  if (!ok) throw new Error("bad signature");
  const claims = JSON.parse(b64url(p).toString()) as { iss: string; aud: string | string[]; exp: number; email: string; name: string; groups?: string[] };
  assert.equal(claims.iss, cfg.issuer);
  assert.ok([claims.aud].flat().includes(CLIENT.id), "token not issued for this client");
  assert.ok(claims.exp * 1000 > Date.now(), "token expired");
  return claims;
}

// Password grant is enabled on the local client only, so tests can sign in without a browser.
async function signIn(cfg: { token_endpoint: string }, username: string, password = "password") {
  const r = await fetch(cfg.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "password", client_id: CLIENT.id, client_secret: CLIENT.secret, username, password, scope: "openid email profile" }),
  });
  return { status: r.status, body: (await r.json()) as { id_token?: string; error?: string } };
}

describe("local IdP (Keycloak)", () => {
  let cfg: Awaited<ReturnType<typeof waitForIdp>>;
  before(async () => {
    cfg = await waitForIdp();
  });

  async function claimsFor(username: string): Promise<Claims> {
    const { body } = await signIn(cfg, username);
    assert.ok(body.id_token, `no id_token for ${username}`);
    const c = await verifyIdToken(body.id_token, cfg);
    return { email: c.email, name: c.name, idpGroups: c.groups ?? [] };
  }

  test("OIDC: a builder's IdP groups become access groups", async () => {
    const claims = await claimsFor("dan");
    assert.equal(claims.email, "dan@kuriko.test");
    const p = resolvePrincipal(claims, policy);
    assert.equal(p.role, "Builder");
    assert.deepEqual(p.groups.map((g) => g.id), ["sales"]);
    assert.equal(authorize(p, { connector: "hubspot", resource: "deals", access: "write" }).allowed, true);
  });

  test("OIDC: a viewer only gets their own data", async () => {
    const p = resolvePrincipal(await claimsFor("priya"), policy);
    assert.equal(p.role, "Viewer");
    assert.equal(authorize(p, { connector: "hubspot", resource: "deals", access: "read" }).allowed, false);
    assert.equal(authorize(p, { connector: "db", resource: "tickets", access: "read" }).allowed, true);
  });

  test("OIDC: wrong password gets no token", async () => {
    const { status, body } = await signIn(cfg, "dan", "nope");
    // RFC 6749 §5.2: bad resource-owner credentials are a 400 invalid_grant.
    assert.equal(status, 400);
    assert.equal(body.error, "invalid_grant");
    assert.equal(body.id_token, undefined);
  });

  test("OIDC: a tampered token is rejected", async () => {
    const { body } = await signIn(cfg, "priya");
    const [h, p, s] = body.id_token!.split(".");
    const payload = JSON.parse(b64url(p!).toString());
    payload.groups = ["kuriko-admins", "sales-team"];
    const forged = `${h}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${s}`;
    await assert.rejects(verifyIdToken(forged, cfg), /bad signature/);
  });

  test("SAML: the IdP publishes signed metadata for the SAML client", async () => {
    const xml = await (await fetch(`${ISSUER}/protocol/saml/descriptor`)).text();
    assert.match(xml, /IDPSSODescriptor/);
    assert.match(xml, /X509Certificate/);
    assert.match(xml, /SingleSignOnService/);
  });
});
