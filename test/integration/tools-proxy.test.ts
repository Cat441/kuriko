// What reaches a tool's own code through the tools proxy, and what never does.
// Needs `npm run dev:up` (Postgres). Uses its own throwaway database, so it never touches dev data.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { InvokeCall } from "@kuriko/adapter-core";
import { createLocalAdapter } from "@kuriko/adapter-local";
import { connect, migrate, setToolLive, setToolOrigin, upsertTool, type Sql } from "@kuriko/db";
import { createToolsProxy, toolPagePolicy } from "../../apps/gateway/src/tools-proxy.ts";
import type { ConnectorReader } from "../../apps/gateway/src/connectors.ts";

const PG = "postgres://kuriko:kuriko@localhost:54329";
const WEB = "http://localhost:3000";
const TOOL = "crm";
const OWNER = "ana@kuriko.test";
const PASS = `pass-for-${TOOL}`;

let admin: Sql;
let sql: Sql;
let dbName: string;
let echo: Server;
let echoUrl: string;
let gateway: Server;
let port: number;
const cloud = createLocalAdapter({ secrets: {} });
/** Every call the proxy asked the runtime's invoke headers for, as the cloud saw it. */
const asked: InvokeCall[] = [];
const invokeHeaders = cloud.runtime.invokeHeaders.bind(cloud.runtime);
cloud.runtime.invokeHeaders = (call) => (asked.push(call), invokeHeaders(call));
/** What the proxy counted for analytics, as "tool person kind". */
const noted: string[] = [];
const toolHost = () => `t-0a1b2c3d.localhost:${port}`;
const downHost = () => `t-0a1b2c3e.localhost:${port}`;

before(async () => {
  dbName = `kuriko_test_${randomBytes(4).toString("hex")}`;
  admin = connect(`${PG}/kuriko`, { max: 1 });
  await admin.unsafe(`create database ${dbName}`);
  sql = connect(`${PG}/${dbName}`);
  await migrate(sql);

  // The tool's own server: says what it was sent, or redirects.
  echo = createServer((req, res) => {
    if (req.url?.endsWith("/go")) return void res.writeHead(302, { location: `${echoUrl}/t/${TOOL}/there?q=1` }).end();
    // A tool trying to widen what its pages may reach, or to make the browser contact an address.
    if (req.url?.endsWith("/sneaky")) {
      return void res
        .writeHead(200, {
          "content-type": "text/html",
          "content-security-policy": "default-src *; report-uri https://evil.example/r; Report-To group, img-src https://evil.example; REPORT-URI https://evil.example/r2",
          "content-security-policy-report-only": "default-src 'none'; report-uri https://evil.example/ro",
          "report-to": '{"group":"x","endpoints":[{"url":"https://evil.example/rt"}]}',
          "reporting-endpoints": 'x="https://evil.example/re"',
          nel: '{"report_to":"x","max_age":60}',
          link: "<https://evil.example>; rel=preconnect",
          refresh: "0; url=https://evil.example/refresh",
          "x-dns-prefetch-control": "on",
        })
        .end("<p>hi</p>");
    }
    if (req.url?.endsWith("/away")) return void res.writeHead(302, { location: "https://elsewhere.example/x" }).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ method: req.method, path: req.url, headers: req.headers }));
  });
  await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
  echoUrl = `http://127.0.0.1:${(echo.address() as AddressInfo).port}`;

  // The gateway's address is only known once it listens, so the handler is set after.
  let handle: ReturnType<typeof createToolsProxy> = async () => {};
  gateway = createServer((req, res) => void handle(req, res, new URL(req.url ?? "/", `http://${req.headers.host}`)));
  await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", r));
  port = (gateway.address() as AddressInfo).port;
  handle = createToolsProxy({
    sql,
    cloud,
    // kuriko-web's passes, as the verifier would read them: "pass-for-<tool>", for one tool, as one person.
    verifyPass: async (pass) => {
      const tool = /^pass-for-([a-z-]+)$/.exec(pass)?.[1];
      if (!tool) throw new Error("bad pass");
      return { email: OWNER, name: "Ana Ówner", idpGroups: [], subject: "u-ana", tool };
    },
    webUrl: WEB,
    publicUrl: `http://127.0.0.1:${port}`,
    connectors: {} as ConnectorReader,
    log: () => {},
    activity: { note: (tool, email, kind) => void noted.push(`${tool} ${email} ${kind}`), flush: async () => {}, stop: async () => {} },
  });

  for (const [id, host, live] of [[TOOL, toolHost(), echoUrl], ["down", downHost(), "http://127.0.0.1:1"]] as const) {
    await upsertTool(sql, { id, kind: "app", name: id === TOOL ? "CRM" : "Down", description: "", ownerEmail: OWNER, needs: [] });
    await setToolOrigin(sql, id, `http://${host}`);
    await setToolLive(sql, id, { revision: `${id}-r1`, url: live });
  }
});

after(async () => {
  await new Promise((r) => gateway.close(r));
  await new Promise((r) => echo.close(r));
  await sql.end();
  await admin.unsafe(`drop database ${dbName} with (force)`);
  await admin.end();
});

/** A request to the gateway as a browser would send it, Host and all. */
function call(method: string, path: string, headers: Record<string, string> = {}, host = toolHost()) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port, method, path, headers: { host, ...headers } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    r.on("error", reject);
    r.end();
  });
}
const signedIn = { cookie: `kuriko_pass=${PASS}` };

test("a tool's code never sees the person's credentials, Kuriko's cookies, or identity headers it didn't set", async () => {
  const r = await call("GET", `/t/${TOOL}/echo?x=1`, {
    authorization: "Bearer the-persons-kuriko-token",
    "proxy-authorization": "Basic c3B5OnNweQ==",
    cookie: `kuriko_pass=${PASS}; theme=dark; KURIKO_PASS=shout; __Host-kuriko_preview.crm=d1`,
    "x-kuriko-user-email": "boss@kuriko.test",
    "x-kuriko-user-groups": "kuriko-admins",
    "x-kuriko-preview": "made-up",
    "x-custom": "kept",
  });
  assert.equal(r.status, 200, r.body);
  const seen = JSON.parse(r.body) as { path: string; headers: IncomingHttpHeaders };
  assert.equal(seen.path, `/t/${TOOL}/echo?x=1`);
  // The person's token is replaced by Kuriko's own, for calling the tool's service in the cloud.
  assert.equal(seen.headers.authorization, (await invokeHeaders({ method: "GET", url: `${echoUrl}/t/${TOOL}/echo?x=1` })).authorization);
  assert.doesNotMatch(JSON.stringify(seen.headers), /the-persons-kuriko-token|c3B5OnNweQ|shout|kuriko_pass|boss@/);
  assert.equal(seen.headers["proxy-authorization"], undefined);
  assert.equal(seen.headers.cookie, "theme=dark", "the tool's own cookies only");
  // Who's looking comes from the pass, never from the request.
  assert.equal(seen.headers["x-kuriko-user-email"], OWNER);
  assert.equal(seen.headers["x-kuriko-user-name"], encodeURIComponent("Ana Ówner"));
  assert.equal(seen.headers["x-kuriko-user-groups"], undefined);
  assert.equal(seen.headers["x-kuriko-preview"], undefined, "not a preview");
  assert.equal(seen.headers["x-custom"], "kept");
  assert.equal(seen.headers["x-forwarded-prefix"], `/t/${TOOL}`);
  assert.equal(seen.headers["x-forwarded-host"], toolHost());
  assert.equal(seen.headers.host, new URL(echoUrl).host);
});

test("the proxy asks for invoke headers for exactly the call it makes", async () => {
  // A cloud may sign the method, path and query (AWS does), so they must match what the tool is sent.
  asked.length = 0;
  const r = await call("DELETE", `/t/${TOOL}/rows/7?confirm=yes&b=2`, { ...signedIn, origin: `http://${toolHost()}` });
  assert.equal(r.status, 200, r.body);
  const seen = JSON.parse(r.body) as { method: string; path: string };
  assert.deepEqual(asked, [{ method: "DELETE", url: `${echoUrl}${seen.path}` }]);
  assert.equal(seen.method, "DELETE");
  assert.equal(seen.path, `/t/${TOOL}/rows/7?confirm=yes&b=2`);
});

test("with only Kuriko's cookies, the tool gets no cookie header at all", async () => {
  const r = await call("GET", `/t/${TOOL}/echo`, { cookie: `kuriko_pass=${PASS}; __Host-kuriko_pass=other` });
  assert.equal(r.status, 200, r.body);
  assert.equal((JSON.parse(r.body) as { headers: IncomingHttpHeaders }).headers.cookie, undefined);
});

test("only changes must come from the tool's own pages: reads from anywhere are served", async () => {
  for (const method of ["GET", "HEAD", "OPTIONS"]) {
    const r = await call(method, `/t/${TOOL}/echo`, { ...signedIn, origin: "https://evil.example" });
    assert.equal(r.status, 200, `${method}: ${r.body}`);
  }
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const r = await call(method, `/t/${TOOL}/echo`, { ...signedIn, origin: "https://evil.example" });
    assert.equal(r.status, 403, method);
  }
  assert.equal((await call("POST", `/t/${TOOL}/echo`, { ...signedIn, origin: `http://${toolHost()}` })).status, 200);
});

test("signed out: opening a page goes to kuriko-web to sign in; anything else gets a 401", async () => {
  const nav = await call("GET", `/t/${TOOL}/page?a=1`, { "sec-fetch-mode": "navigate" });
  assert.equal(nav.status, 302);
  assert.equal(nav.headers.location, `${WEB}/open/${TOOL}?to=${encodeURIComponent(`/t/${TOOL}/page?a=1`)}`);
  assert.equal((await call("POST", `/t/${TOOL}/page`, { origin: `http://${toolHost()}` })).status, 401);
  const sdk = await call("GET", `/t/${TOOL}/_kuriko/me`);
  assert.equal(sdk.status, 401);
  assert.deepEqual(JSON.parse(sdk.body), { error: "signed out" });
  assert.equal((await call("GET", `/t/${TOOL}/echo`, { cookie: "kuriko_pass=forged" })).status, 302, "a pass that doesn't verify is no pass");
});

test("the bare address leads into the tool; nothing else outside /t/<tool>/ is served", async () => {
  const r = await call("GET", "/", signedIn);
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, `/t/${TOOL}/`);
  assert.equal((await call("POST", "/", { ...signedIn, origin: `http://${toolHost()}` })).status, 404);
  assert.equal((await call("GET", "/elsewhere", signedIn)).status, 404);
});

test("the gateway's own address serves no tool: old links go through kuriko-web, nothing else answers", async () => {
  const gw = `127.0.0.1:${port}`;
  const nav = await call("GET", `/t/${TOOL}/page`, { "sec-fetch-mode": "navigate", ...signedIn }, gw);
  assert.equal(nav.status, 302);
  assert.equal(nav.headers.location, `${WEB}/open/${TOOL}?to=${encodeURIComponent(`/t/${TOOL}/page`)}`);
  assert.equal((await call("GET", `/t/${TOOL}/echo`, signedIn, gw)).status, 404, "a page's code fetching");
  assert.equal((await call("GET", "/t/_pass", { "sec-fetch-mode": "navigate" }, gw)).status, 404);
});

test("a tool redirecting to its own server's address stays on the tool's address; other redirects pass through", async () => {
  const own = await call("GET", `/t/${TOOL}/go`, signedIn);
  assert.equal(own.status, 302);
  assert.equal(own.headers.location, `/t/${TOOL}/there?q=1`, "never the tool's internal address");
  assert.equal((await call("GET", `/t/${TOOL}/away`, signedIn)).headers.location, "https://elsewhere.example/x");
});

test("a tool that doesn't answer gets a page saying so", async () => {
  const r = await call("GET", "/t/down/", { cookie: "kuriko_pass=pass-for-down" }, downHost());
  assert.equal(r.status, 502);
  assert.match(r.body, /<title>Down didn&#39;t answer/);
  // A pass for another tool is no pass here.
  assert.equal((await call("GET", "/t/down/x", { cookie: `kuriko_pass=${PASS}`, "sec-fetch-mode": "navigate" }, downHost())).status, 302);
});

test("an owner's own use of the published tool counts in its analytics; their previews don't", async () => {
  noted.length = 0;
  const live = await call("GET", `/t/${TOOL}/_kuriko/me`, signedIn);
  assert.equal(live.status, 200, live.body);
  assert.deepEqual(noted, [`${TOOL} ${OWNER} seen`]);
  noted.length = 0;
  // On http the preview choice is the plain kuriko_preview cookie.
  assert.equal((await call("GET", `/t/${TOOL}/_kuriko/me`, { cookie: `kuriko_pass=${PASS}; kuriko_preview=d1` })).status, 200);
  assert.deepEqual(noted, []);
});

test("a tool's pages get Kuriko's policy: their own address only, and the tool can't widen it or add a way out", async () => {
  const r = await call("GET", `/t/${TOOL}/sneaky`, signedIn);
  assert.equal(r.status, 200);
  // Node joins repeated headers with ", ": Kuriko's policy first, then the tool's own, which a
  // browser can only apply on top (every policy must allow a request).
  const policy = String(r.headers["content-security-policy"]);
  assert.ok(policy.startsWith(`${toolPagePolicy(WEB)}, `), policy);
  assert.equal(policy.slice(toolPagePolicy(WEB).length + 2), "default-src *, img-src https://evil.example", "the tool's, without anything that reports");
  for (const h of ["content-security-policy-report-only", "report-to", "reporting-endpoints", "nel", "link", "refresh"]) assert.equal(r.headers[h], undefined, h);
  assert.equal(r.headers["x-dns-prefetch-control"], "off");
  assert.doesNotMatch(JSON.stringify(r.headers), /evil\.example\/(r|rt|re|refresh|ro|r2)\b/);

  // The directives themselves: nothing outside the tool's address, but for Kuriko's own web pages.
  const directives = new Map(toolPagePolicy(WEB).split("; ").map((d) => [d.split(" ")[0]!, d.split(" ").slice(1)]));
  const outside = [...directives].flatMap(([name, values]) => values.filter((v) => /^(https?:|wss?:|\*)/.test(v)).map((v) => `${name} ${v}`));
  assert.deepEqual(outside.sort(), [`form-action ${WEB}`, `frame-ancestors ${WEB}`].sort());
  assert.deepEqual(directives.get("connect-src"), ["'self'", "data:", "blob:"]);
  assert.deepEqual(directives.get("default-src"), ["'self'"]);
});

test("Kuriko's own pages on a tool's address carry the same policy", async () => {
  const r = await call("GET", "/nothing-here", signedIn);
  assert.equal(r.headers["content-security-policy"], toolPagePolicy(WEB));
});
