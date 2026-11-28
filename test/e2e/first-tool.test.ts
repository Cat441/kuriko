// Someone's first tool, end to end, on a local Kuriko: Claude (as dan) registers a tool, deploys its
// pages and publishes it; dan opens it in a browser and gets its page. The local cloud really builds
// and runs it (Docker), so this is what proves a fresh checkout works, not only that deploys are tracked.
//
// Needs `npm run dev:up` and `npm run dev:web` and Docker (port 3939 free; this starts its own gateway).
// Or against a running Kuriko (`npm run try`): KURIKO_GATEWAY_URL=http://localhost:3939.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { createLocalAdapter, type LocalAdapter } from "@kuriko/adapter-local";
import { connect, type Sql } from "@kuriko/db";
import { startGateway } from "@kuriko/gateway";
import { createVerifier } from "../../apps/gateway/src/auth.ts";
import { createConnectorReader, type ConnectorReader } from "../../apps/gateway/src/connectors.ts";
import { Jar, WEB, claudeCodeSignIn, mcpClient, ssoSignIn } from "./helpers.ts";

const EXTERNAL_GATEWAY = process.env.KURIKO_GATEWAY_URL;
const ISSUER = `${WEB}/api/auth`;
const TOOL = `first-${randomBytes(3).toString("hex")}`;
const GREETING = `Hello from ${TOOL}`;

let sql: Sql;
let gw: { url: string; close(): Promise<void> };
let cloud: LocalAdapter | null = null;
let connectors: ConnectorReader | null = null;
let dataDir: string | null = null;
let client: Client | null = null;

before(async () => {
  sql = connect("postgres://kuriko:kuriko@localhost:54329/kuriko", { max: 2 });
  if (EXTERNAL_GATEWAY) {
    gw = { url: EXTERNAL_GATEWAY, close: async () => {} };
    return;
  }
  dataDir = mkdtempSync(join(tmpdir(), "kuriko-first-tool-"));
  cloud = createLocalAdapter({ secrets: JSON.parse(readFileSync(new URL("../../dev/secrets.local.json", import.meta.url), "utf8")), serve: { port: 0 }, dataDir });
  connectors = createConnectorReader(cloud.secrets);
  gw = await startGateway({
    port: 3939, // kuriko-web mints passes and MCP tokens for its configured gateway
    issuer: ISSUER,
    sql,
    connectors,
    cloud,
    verify: createVerifier({ issuer: ISSUER, audience: "http://localhost:3939/mcp", groupsClaim: "groups", requireTyp: "at+jwt" }),
    verifyPass: (audience) => createVerifier({ issuer: ISSUER, audience, groupsClaim: "groups" }),
    webUrl: WEB,
    log: () => {},
  });
});

after(async () => {
  await client?.close().catch(() => {});
  if (sql) await sql`delete from tools where id = ${TOOL}`.catch(() => {});
  await cloud?.runtime.destroy(TOOL).catch(() => {});
  // A gateway of its own (npm run try) has its containers too: they're labelled with the tool.
  if (EXTERNAL_GATEWAY) {
    try {
      const ids = execFileSync("docker", ["ps", "-aq", "--filter", `label=kuriko.tool=${TOOL}`], { encoding: "utf8" }).split(/\s+/).filter(Boolean);
      if (ids.length) execFileSync("docker", ["rm", "-f", ...ids]);
    } catch {}
  }
  await gw?.close();
  await cloud?.close();
  await connectors?.close();
  await sql?.end();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test("a first tool: Claude builds and publishes it, and it opens in the browser", async () => {
  const r = await claudeCodeSignIn(gw.url, "dan");
  assert.ok(r.tokens, JSON.stringify(r.error));
  const mcp = await mcpClient(gw.url, r.tokens.access_token);
  client = mcp.client;
  const { call } = mcp;

  const reg = await call("register_tool", { id: TOOL, name: "First tool", description: "Says hello", needs: [] });
  assert.equal(reg.error, false, JSON.stringify(reg.body));

  const files = [
    { path: "index.html", content: `<!doctype html><link rel="stylesheet" href="./_kuriko/ui.css"><h1>${GREETING}</h1><script type="module" src="./app.js"></script>` },
    { path: "app.js", content: `document.title = ${JSON.stringify(GREETING)};\n` },
  ];
  let d = await call("deploy_files", { id: TOOL, message: "first version", files });
  assert.equal(d.error, false, JSON.stringify(d.body));
  // The first build on a machine pulls the base image, so it can outlast deploy_files' wait.
  for (const deadline = Date.now() + 10 * 60_000; d.body.state !== "ready" && d.body.state !== "failed" && Date.now() < deadline; ) {
    await new Promise((res) => setTimeout(res, 3000));
    d = await call("deploy_status", { id: TOOL, deploy: d.body.deploy });
  }
  assert.equal(d.body.state, "ready", JSON.stringify(d.body));

  const pub = await call("publish_tool", { id: TOOL });
  assert.equal(pub.error, false, JSON.stringify(pub.body));

  // Dan opens it as a browser does: kuriko-web hands a pass to the tool's own address, which serves it.
  const jar = new Jar();
  await ssoSignIn(jar, { username: "dan" });
  const open = await jar.fetch(`${WEB}/open/${TOOL}`);
  assert.equal(open.status, 200);
  const html = await open.text();
  const field = (n: string) => new RegExp(`name="${n}" value="([^"]*)"`).exec(html)?.[1]?.replaceAll("&#47;", "/");
  const action = /<form method="post" action="([^"]+)"/.exec(html)?.[1]?.replaceAll("&#47;", "/");
  assert.ok(action && field("pass") && field("to"), html);
  const accepted = await jar.fetch(action, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: new URL(WEB).origin }, body: new URLSearchParams({ pass: field("pass")!, to: field("to")! }) });
  assert.equal(accepted.status, 303);
  const origin = new URL(action).origin;
  // Through the check that the browser kept the pass's cookie, then on into the tool.
  const checked = await jar.fetch(`${origin}${accepted.headers.get("location")}`);
  assert.equal(checked.status, 303);
  const page = await jar.fetch(`${origin}${checked.headers.get("location")}`);
  const body = await page.text();
  assert.equal(page.status, 200, body.slice(0, 500));
  assert.match(body, new RegExp(GREETING), "the tool's own page, served by the container it was built into");

  const script = await jar.fetch(`${origin}/t/${TOOL}/app.js`, { headers: { accept: "*/*", "sec-fetch-mode": "no-cors" } });
  assert.equal(script.status, 200);
  assert.match(await script.text(), /document\.title/);
});
