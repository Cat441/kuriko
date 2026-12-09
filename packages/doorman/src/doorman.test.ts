import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { createDoorman, INVOKE_HEADER } from "./doorman.ts";

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const gateway = generateKeyPairSync("ec", { namedCurve: "P-256" });
const other = generateKeyPairSync("ec", { namedCurve: "P-256" });
const now = () => Math.floor(Date.now() / 1000);

/** A token as the gateway makes one; each field can be changed to make a bad one. */
function token(o: { key?: KeyObject; kid?: string; alg?: string; aud?: string; iss?: string; iat?: number; exp?: number } = {}) {
  const head = b64({ alg: o.alg ?? "ES256", typ: "JWT", kid: o.kid ?? "k1" });
  const iat = o.iat ?? now();
  const body = b64({ iss: o.iss ?? "kuriko", aud: o.aud ?? "tool:crm", iat, exp: o.exp ?? iat + 600 });
  const sig = sign("sha256", Buffer.from(`${head}.${body}`), { key: o.key ?? gateway.privateKey, dsaEncoding: "ieee-p1363" });
  return `${head}.${body}.${sig.toString("base64url")}`;
}

const listen = (s: Server) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));

describe("doorman", () => {
  let tool: Server, door: Server, placeholder: Server;
  let toolPort = 0, doorPort = 0, placeholderPort = 0;
  const seen: Record<string, string | string[] | undefined>[] = [];

  before(async () => {
    // The tool: echoes what it was sent, and upgrades a socket into an echo.
    tool = createServer((req, res) => {
      seen.push(req.headers);
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => res.writeHead(200, { "content-type": "application/json", "x-tool": "yes" }).end(JSON.stringify({ path: req.url, method: req.method, body })));
    });
    tool.on("upgrade", (req, socket) => {
      seen.push(req.headers);
      socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: echo\r\nconnection: upgrade\r\n\r\n");
      socket.pipe(socket);
    });
    toolPort = await listen(tool);
    const keys = { k1: gateway.publicKey.export({ format: "jwk" }) };
    door = createDoorman({ toolId: "crm", keys, upstreamPort: toolPort });
    doorPort = await listen(door);
    placeholder = createDoorman({ toolId: "crm", keys });
    placeholderPort = await listen(placeholder);
  });
  after(() => {
    for (const s of [tool, door, placeholder]) s.close();
  });

  const call = (headers: Record<string, string> = {}, init: RequestInit = {}, port = doorPort) => fetch(`http://127.0.0.1:${port}/page?x=1`, { ...init, headers });

  test("lets the gateway's token for this tool through, and the tool never sees the token", async () => {
    seen.length = 0;
    const res = await call({ [INVOKE_HEADER]: token(), "x-other": "kept" }, { method: "POST", body: "hello" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-tool"), "yes");
    assert.deepEqual(await res.json(), { path: "/page?x=1", method: "POST", body: "hello" });
    assert.equal(seen[0]![INVOKE_HEADER], undefined);
    assert.equal(seen[0]!["x-other"], "kept");
  });

  test("refuses everything else, and the tool never hears of it", async () => {
    seen.length = 0;
    const [head, body] = token().split(".");
    const bad: [string, Record<string, string>][] = [
      ["no token", {}],
      ["garbage", { [INVOKE_HEADER]: "x.y.z" }],
      ["another tool's token", { [INVOKE_HEADER]: token({ aud: "tool:billing" }) }],
      ["a token for a tool whose id starts the same", { [INVOKE_HEADER]: token({ aud: "tool:crm-x" }) }],
      ["signed by someone else", { [INVOKE_HEADER]: token({ key: other.privateKey }) }],
      ["an unknown key id", { [INVOKE_HEADER]: token({ kid: "k2" }) }],
      ["expired", { [INVOKE_HEADER]: token({ iat: now() - 900, exp: now() - 120 }) }],
      ["valid for too long", { [INVOKE_HEADER]: token({ exp: now() + 3600 }) }],
      ["issued in the future", { [INVOKE_HEADER]: token({ iat: now() + 600, exp: now() + 900 }) }],
      ["another issuer", { [INVOKE_HEADER]: token({ iss: "someone" }) }],
      ["alg none", { [INVOKE_HEADER]: `${b64({ alg: "none", kid: "k1" })}.${body}.` }],
      ["HS256 keyed with the public key", { [INVOKE_HEADER]: `${b64({ alg: "HS256", kid: "k1" })}.${body}.${createHmac("sha256", JSON.stringify(gateway.publicKey.export({ format: "jwk" }))).update(`${head}.${body}`).digest("base64url")}` }],
      ["a changed payload", { [INVOKE_HEADER]: `${head}.${b64({ iss: "kuriko", aud: "tool:crm", iat: now(), exp: now() + 600, extra: 1 })}.${token().split(".")[2]}` }],
      ["in Authorization instead", { authorization: `Bearer ${token()}` }],
    ];
    for (const [why, headers] of bad) assert.equal((await call(headers)).status, 401, why);
    assert.equal(seen.length, 0, "nothing reached the tool");
  });

  test("before anything is published it's the placeholder, still only for Kuriko", async () => {
    assert.equal((await call({}, {}, placeholderPort)).status, 401);
    const res = await call({ [INVOKE_HEADER]: token() }, {}, placeholderPort);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /hasn't been published yet/);
  });

  test("a tool that isn't answering is a 502, not a hang", async () => {
    const dead = createDoorman({ toolId: "crm", keys: { k1: gateway.publicKey.export({ format: "jwk" }) }, upstreamPort: 1 });
    const port = await listen(dead);
    try {
      assert.equal((await call({ [INVOKE_HEADER]: token() }, {}, port)).status, 502);
    } finally {
      dead.close();
    }
  });

  test("upgrades (WebSockets) need the token too, and then carry bytes both ways", async () => {
    const upgrade = (headers: string) =>
      new Promise<string>((resolve) => {
        const s = connect(doorPort, "127.0.0.1", () => s.write(`GET /ws HTTP/1.1\r\nhost: x\r\nconnection: upgrade\r\nupgrade: echo\r\n${headers}\r\n`));
        let got = "";
        s.on("data", (d) => {
          got += d;
          if (got.includes("101") && !got.includes("ping")) s.write("ping");
          if (got.includes("ping") || got.includes("401")) (s.end(), resolve(got));
        });
        s.on("close", () => resolve(got));
      });
    assert.match(await upgrade(""), /^HTTP\/1.1 401/);
    seen.length = 0;
    const ok = await upgrade(`${INVOKE_HEADER}: ${token()}\r\n`);
    assert.match(ok, /^HTTP\/1.1 101[\s\S]*ping$/);
    assert.equal(seen[0]![INVOKE_HEADER], undefined, "the tool's upgrade request has no token");
  });

  test("only P-256 keys are accepted as the gateway's", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    assert.throws(() => createDoorman({ toolId: "crm", keys: { k1: rsa.publicKey.export({ format: "jwk" }) } }), /P-256/);
  });
});
