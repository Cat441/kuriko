// Opening a tool as a person would: kuriko-web checks the session, asks the gateway for the tool's
// own address, and hands that address a pass for that one tool (signed with Kuriko's own key, for the
// gateway's /t audience); the gateway turns it into a sign-in there, and the tool opens. Needs
// `npm run dev:up` and `npm run dev:web` (port 3939 free).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createLocalAdapter } from "@kuriko/adapter-local";
import { connect, type Sql } from "@kuriko/db";
import { startGateway } from "@kuriko/gateway";
import { createVerifier } from "../../apps/gateway/src/auth.ts";
import { createConnectorReader, type ConnectorReader } from "../../apps/gateway/src/connectors.ts";
import { Jar, WEB, ssoSignIn } from "./helpers.ts";

const ISSUER = `${WEB}/api/auth`;
const TOOL = `e2e-${randomBytes(3).toString("hex")}`;
let sql: Sql;
let connectors: ConnectorReader;
let gw: Awaited<ReturnType<typeof startGateway>>;

before(async () => {
  sql = connect("postgres://kuriko:kuriko@localhost:54329/kuriko", { max: 2 });
  const cloud = createLocalAdapter({ secrets: JSON.parse(await readFile(new URL("../../dev/secrets.local.json", import.meta.url), "utf8")) });
  connectors = createConnectorReader(cloud.secrets);
  gw = await startGateway({
    port: 3939, // kuriko-web mints passes for its configured gateway
    issuer: ISSUER,
    sql,
    connectors,
    cloud,
    verify: createVerifier({ issuer: ISSUER, audience: "http://localhost:3939/mcp", groupsClaim: "groups", requireTyp: "at+jwt" }),
    verifyPass: (audience) => createVerifier({ issuer: ISSUER, audience, groupsClaim: "groups" }),
    webUrl: WEB,
    log: () => {},
  });
  await sql`insert into tools (id, name, description, owner_email) values (${TOOL}, 'E2E', 'Opened by the e2e suite', 'dan@kuriko.test')`;
});

after(async () => {
  if (sql) await sql`delete from tools where id = ${TOOL}`;
  await gw?.close();
  await connectors?.close();
  await sql?.end();
});

/** kuriko-web's hand-off page: a form that posts the pass to the gateway. */
function handOff(html: string) {
  const action = /<form method="post" action="([^"]+)"/.exec(html)?.[1];
  const field = (n: string) => new RegExp(`name="${n}" value="([^"]*)"`).exec(html)?.[1]?.replaceAll("&#47;", "/");
  assert.ok(action && field("pass") && field("to"), html);
  return { action: action.replaceAll("&#47;", "/"), pass: field("pass")!, to: field("to")! };
}

describe("opening a tool", () => {
  test("signed out: kuriko-web sends you to sign in, and back to the tool after", async () => {
    const r = await new Jar().fetch(`${WEB}/open/${TOOL}?to=${encodeURIComponent(`/t/${TOOL}/x`)}`);
    assert.equal(r.status, 302);
    const next = new URL(r.headers.get("location")!).searchParams.get("next");
    assert.equal(next, `/open/${TOOL}?to=${encodeURIComponent(`/t/${TOOL}/x`)}`);
  });

  test("in Kuriko's frame, a lapsed pass renews itself; signed out, sign-in opens in its own tab", async () => {
    const jar = new Jar();
    await ssoSignIn(jar, { username: "dan" });
    const frame = (who: Jar, site: string) => who.fetch(`${WEB}/open/${TOOL}`, { headers: { "sec-fetch-dest": "iframe", "sec-fetch-site": site } });
    // Sent here from the tool's address, the browser leaves the session cookie off: ask again from here.
    const first = await frame(new Jar(), "cross-site");
    assert.equal(first.status, 200);
    assert.match(await first.text(), /location\.replace\(location\.pathname \+ location\.search\)/);
    // Asked from Kuriko's own page, the cookie comes along and a fresh pass goes to the tool.
    handOff(await (await frame(jar, "same-origin")).text());
    // No session even then: never the sign-in page in the frame, and no asking again.
    const out = await frame(new Jar(), "same-origin");
    assert.equal(out.status, 401);
    const html = await out.text();
    assert.ok(html.includes(`href="/sign-in?next=${encodeURIComponent(`/tools/${TOOL}`)}" target="_blank"`), html);
    assert.doesNotMatch(html, /location\.replace/);
  });

  test("signed in: the pass gets you into the tool at its own address, as you", async () => {
    const jar = new Jar();
    await ssoSignIn(jar, { username: "dan" });
    const open = await jar.fetch(`${WEB}/open/${TOOL}`);
    assert.equal(open.status, 200);
    const f = handOff(await open.text());
    // The tool's own address, never the gateway's.
    const origin = (await sql`select origin from tools where id = ${TOOL}`)[0]!.origin as string;
    assert.match(String(origin), /^http:\/\/t-[0-9a-f]{8}\.localhost:3939$/);
    assert.equal(f.action, `${origin}/t/_pass`);
    assert.equal(f.to, `/t/${TOOL}/`);

    // The pass is for opening tools only: the MCP endpoint refuses it.
    const mcp = await fetch(`${gw.url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${f.pass}`, "content-type": "application/json" }, body: "{}" });
    assert.equal(mcp.status, 401);

    const accepted = await jar.fetch(f.action, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: new URL(WEB).origin }, body: new URLSearchParams({ pass: f.pass, to: f.to }) });
    assert.equal(accepted.status, 303);
    // Through the check that the browser kept the pass's cookie, then on into the tool.
    const checked = await jar.fetch(`${origin}${accepted.headers.get("location")}`);
    assert.equal(checked.status, 303);
    assert.equal(checked.headers.get("location"), `/t/${TOOL}/`);
    const tool = await jar.fetch(`${origin}${checked.headers.get("location")}`);
    // Dan owns it and it isn't published, so he's told how to publish: proof the gateway knows it's him.
    assert.equal(tool.status, 404);
    assert.match(await tool.text(), /Nobody can open it until you publish/);

    // The pass opens this tool only: at the gateway's own address it opens nothing.
    const elsewhere = await fetch(`${gw.url}/t/_pass`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: new URL(WEB).origin }, body: new URLSearchParams({ pass: f.pass, to: f.to }) });
    assert.equal(elsewhere.status, 404);
  });
});
