// Plays Claude Code end to end: discover auth from the gateway, OAuth (PKCE + CIMD client id) through
// Kuriko's web app, SSO at Keycloak, consent, token, then MCP calls as that person.
// Needs `npm run dev:up` and `npm run dev:web` (port 3939 must be free; this starts its own gateway).
// Or `npm run stack:up` with KURIKO_GATEWAY_URL=http://localhost:3939 to test the gateway container.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { createLocalAdapter } from "@kuriko/adapter-local";
import { connect, type Sql } from "@kuriko/db";
import { startGateway } from "@kuriko/gateway";
import { createVerifier } from "../../apps/gateway/src/auth.ts";
import { createConnectorReader, type ConnectorReader } from "../../apps/gateway/src/connectors.ts";
import { CLAUDE_CODE, WEB, claudeCodeSignIn as signIn, mcpClient } from "./helpers.ts";

/** An already-running gateway (e.g. the container) instead of starting one in-process. */
const EXTERNAL_GATEWAY = process.env.KURIKO_GATEWAY_URL;
const RESOURCE = `${EXTERNAL_GATEWAY ?? "http://localhost:3939"}/mcp`;
const ISSUER = `${WEB}/api/auth`;

let sql: Sql;
let connectors: ConnectorReader;
let gw: { url: string; close(): Promise<void> };
const clients: Client[] = [];

before(async () => {
  if (EXTERNAL_GATEWAY) {
    gw = { url: EXTERNAL_GATEWAY, close: async () => {} };
    return;
  }
  sql = connect("postgres://kuriko:kuriko@localhost:54329/kuriko", { max: 3 });
  const secrets = JSON.parse(await readFile(new URL("../../dev/secrets.local.json", import.meta.url), "utf8"));
  const cloud = createLocalAdapter({ secrets });
  connectors = createConnectorReader(cloud.secrets);
  gw = await startGateway({
    port: 3939,
    issuer: ISSUER,
    sql,
    connectors,
    cloud,
    verify: createVerifier({ issuer: ISSUER, audience: RESOURCE, groupsClaim: "groups", requireTyp: "at+jwt" }),
    verifyPass: (audience) => createVerifier({ issuer: ISSUER, audience, groupsClaim: "groups" }),
    webUrl: WEB,
    log: () => {},
  });
});

after(async () => {
  await Promise.all(clients.map((c) => c.close().catch(() => {})));
  await gw?.close();
  await connectors?.close();
  await sql?.end();
});

const claudeCodeSignIn = (username: string, clientId = CLAUDE_CODE) => signIn(gw.url, username, clientId);

async function mcpAs(accessToken: string) {
  const { client, call } = await mcpClient(gw.url, accessToken);
  clients.push(client);
  return call;
}

describe("MCP sign-in (Claude Code flow)", () => {
  test("discover -> SSO -> consent -> token -> MCP calls as that person", async () => {
    const r = await claudeCodeSignIn("dan");
    assert.ok("tokens" in r && r.tokens, JSON.stringify(r));
    const call = await mcpAs(r.tokens.access_token);

    const me = await call("whoami");
    assert.equal(me.body.email, "dan@kuriko.test");
    assert.equal(me.body.role, "Builder");

    const deals = await call("query_data", { connector: "demo-db", resource: "deals" });
    assert.deepEqual(deals.body.masked, ["contact_email"]);
  });

  test("the access token is an RFC 9068 JWT for the gateway only", async () => {
    const r = await claudeCodeSignIn("priya");
    assert.ok("tokens" in r && r.tokens);
    const [h, p] = r.tokens.access_token.split(".");
    const header = JSON.parse(Buffer.from(h!, "base64url").toString());
    const payload = JSON.parse(Buffer.from(p!, "base64url").toString());
    assert.equal(header.alg, "RS256");
    assert.equal(header.typ?.toLowerCase(), "at+jwt");
    assert.equal(payload.iss, ISSUER);
    // Valid for the gateway, and (because `openid` was requested) Kuriko's own userinfo endpoint, nothing else.
    const aud = [payload.aud].flat() as string[];
    assert.ok(aud.includes(RESOURCE));
    assert.deepEqual(aud.filter((a) => a !== RESOURCE), aud.includes(`${ISSUER}/oauth2/userinfo`) ? [`${ISSUER}/oauth2/userinfo`] : []);
    assert.deepEqual(payload.groups, ["support-team"]);
    assert.ok(payload.exp - payload.iat <= 3600, "access tokens are short-lived");
  });

  test("refresh tokens keep the session going without signing in again", async () => {
    const r = await claudeCodeSignIn("dan");
    assert.ok(r.tokens?.refresh_token && r.tokenEndpoint, "expected a refresh token (offline_access)");
    const res = await fetch(r.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: r.tokens.refresh_token, client_id: CLAUDE_CODE, resource: RESOURCE }),
    });
    const next = (await res.json()) as { access_token?: string };
    assert.equal(res.status, 200, JSON.stringify(next));
    const call = await mcpAs(next.access_token!);
    assert.equal((await call("whoami")).body.email, "dan@kuriko.test");
  });

  test("a client that isn't on the allowlist can't even start a sign-in", async () => {
    const r = await claudeCodeSignIn("dan", "https://evil.example/client-metadata.json");
    assert.ok(r.error, "expected the authorization request to be refused");
    // Refused outright: no redirect to sign-in, and nothing sent back to the client's redirect URI.
    assert.ok(r.error.status >= 400, `expected an error status, got ${r.error.status}: ${r.error.body.slice(0, 200)}`);
    assert.doesNotMatch(r.error.body, /sign-in/);
  });

  test("taking a client out of policy stops it at once, even one that signed in before", async () => {
    const r = await claudeCodeSignIn("dan");
    assert.ok(r.tokens?.refresh_token && r.tokenEndpoint);
    const db = connect("postgres://kuriko:kuriko@localhost:54329/kuriko", { max: 1 });
    const refresh = () =>
      fetch(r.tokenEndpoint!, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: r.tokens!.refresh_token!, client_id: CLAUDE_CODE, resource: RESOURCE }),
      });
    try {
      await db`delete from mcp_clients where client = 'claude-code'`;
      // The web app re-reads the list every 15 seconds.
      await new Promise((done) => setTimeout(done, 16_000));
      const res = await refresh();
      const body = (await res.json()) as { error?: string; error_description?: string };
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(body.error, "invalid_client");
      assert.match(body.error_description ?? "", /policy\.yaml/);
      const again = await claudeCodeSignIn("dan");
      assert.ok(again.error && again.error.status >= 400, "a new sign-in is refused too");
    } finally {
      await db`insert into mcp_clients (client) values ('claude-code') on conflict do nothing`;
      await db.end();
    }
  });
});
