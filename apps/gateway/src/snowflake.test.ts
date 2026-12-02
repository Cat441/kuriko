import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { createSnowflake, keyPairToken, privateKey, toRow } from "./snowflake.ts";

const { privateKey: key } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = key.export({ type: "pkcs8", format: "pem" }).toString();
const cfg = { account: "acme-analytics", user: "kuriko_reader", warehouse: "COMPUTE_WH", database: "ANALYTICS", schema: "PUBLIC", role: "KURIKO_READ" };

test("the key-pair token is Snowflake's documented form, signed with the private key", () => {
  const token = keyPairToken({ account: "xy12345.eu-west-1", user: "kuriko_reader" }, key, 1_700_000_000);
  const [h, p, sig] = token.split(".");
  const payload = JSON.parse(Buffer.from(p!, "base64url").toString());
  const fp = createHash("sha256").update(createPublicKey(key).export({ type: "spki", format: "der" })).digest("base64");
  assert.deepEqual(payload, { iss: `XY12345.KURIKO_READER.SHA256:${fp}`, sub: "XY12345.KURIKO_READER", iat: 1_700_000_000, exp: 1_700_003_540 });
  assert.ok(verify("RSA-SHA256", Buffer.from(`${h}.${p}`), createPublicKey(key), Buffer.from(sig!, "base64url")));
});

test("a key with a passphrase, or no key at all, says how to store it", () => {
  const locked = key.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "x" }).toString();
  assert.throws(() => privateKey(locked), /without a passphrase/);
  assert.throws(() => privateKey("not a key"), /unencrypted private key/);
  assert.equal(privateKey(pem).asymmetricKeyType, "rsa");
});

test("reads with bound values and checked names, waits for slow statements, and returns plain rows", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const sf = createSnowflake(cfg, key, (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (calls.length === 1) return Response.json({ statementHandle: "01b2-c3" }, { status: 202 });
    return Response.json({
      resultSetMetaData: { rowType: [{ name: "NAME", type: "text" }, { name: "AMOUNT", type: "fixed", scale: 2 }, { name: "SEATS", type: "fixed", scale: 0 }, { name: "Mixed", type: "boolean" }] },
      data: [["Northwind", "12.30", "40", "true"]],
    });
  }) as typeof fetch);
  const rows = await sf.list("deals", [{ rep_email: { any: ["ana@acme.com"], fold: true }, stage: { any: ["won", "lost"], fold: false } }]);
  assert.deepEqual(rows, [{ name: "Northwind", amount: "12.30", seats: 40, Mixed: true }]);

  assert.equal(calls[0]!.url, "https://acme-analytics.snowflakecomputing.com/api/v2/statements");
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers["x-snowflake-authorization-token-type"], "KEYPAIR_JWT");
  assert.match(headers.authorization!, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  const body = JSON.parse(String(calls[0]!.init.body));
  assert.equal(body.statement, "SELECT * FROM ANALYTICS.PUBLIC.deals WHERE (LOWER(TO_VARCHAR(rep_email)) IN (?) AND TO_VARCHAR(stage) IN (?, ?)) LIMIT 10000");
  assert.deepEqual(body.bindings, { 1: { type: "TEXT", value: "ana@acme.com" }, 2: { type: "TEXT", value: "won" }, 3: { type: "TEXT", value: "lost" } });
  assert.deepEqual([body.warehouse, body.database, body.schema, body.role], ["COMPUTE_WH", "ANALYTICS", "PUBLIC", "KURIKO_READ"]);
  assert.equal(calls[1]!.url, "https://acme-analytics.snowflakecomputing.com/api/v2/statements/01b2-c3");

  await assert.rejects(sf.list("deals; drop table x"), /isn't a Snowflake table name/);
  await assert.rejects(sf.list("deals", [{ "x) or (1=1": { any: ["y"], fold: false } }]), /isn't a Snowflake column name/);
});

test("a big result's other partitions are fetched too, up to the limit", async () => {
  const urls: string[] = [];
  const sf = createSnowflake(cfg, key, (async (url: string) => {
    urls.push(url);
    const part = new URL(url).searchParams.get("partition");
    if (!part) return Response.json({ statementHandle: "h1", resultSetMetaData: { rowType: [{ name: "NAME", type: "text" }], partitionInfo: [{}, {}, {}] }, data: [["a"], ["b"]] });
    return Response.json({ data: part === "1" ? [["c"], ["d"]] : [["e"]] });
  }) as typeof fetch);
  assert.deepEqual((await sf.list("deals")).map((r) => r.name), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(urls.slice(1), [
    "https://acme-analytics.snowflakecomputing.com/api/v2/statements/h1?partition=1",
    "https://acme-analytics.snowflakecomputing.com/api/v2/statements/h1?partition=2",
  ]);
  urls.length = 0;
  assert.deepEqual((await sf.list("deals", null, 3)).map((r) => r.name), ["a", "b", "c"]);
  assert.equal(urls.length, 2, "stops fetching partitions once it has enough");
});

test("Snowflake's refusals become messages an admin can act on", async () => {
  const answer = (status: number, message: string) => createSnowflake(cfg, key, (async () => Response.json({ message }, { status })) as unknown as typeof fetch);
  await assert.rejects(answer(401, "JWT token is invalid.").list("deals"), /RSA_PUBLIC_KEY/);
  await assert.rejects(answer(422, "Object 'ANALYTICS.PUBLIC.NOPE' does not exist or not authorized.").list("nope"), /has no table ANALYTICS\.PUBLIC\.nope/);
  await assert.rejects(answer(422, "SQL compilation error: invalid identifier 'REP'").list("deals"), /row rule/);
});

test("Snowflake's text values become plain values: dates, times, JSON", () => {
  const row = toRow(
    [{ name: "D", type: "date" }, { name: "T", type: "timestamp_ntz" }, { name: "TZ", type: "timestamp_tz" }, { name: "V", type: "variant" }, { name: "R", type: "real" }, { name: "N", type: "text" }],
    ["19000", "1731400000.123000000", "1731400000.000000000 1500", '{"a":1}', "1.5", null],
  );
  assert.deepEqual(row, { d: "2022-01-08", t: "2024-11-12T08:26:40.123Z", tz: "2024-11-12T08:26:40.000Z", v: { a: 1 }, r: 1.5, n: null });
});

test("a request Snowflake never answers, or stops answering partway, ends with a plain message", async (t) => {
  // AbortSignal.timeout doesn't keep the process alive on its own.
  const alive = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(alive));
  const sf = createSnowflake(cfg, key, ((_url: string, init?: RequestInit) => new Promise<Response>((_, no) => init!.signal!.addEventListener("abort", () => no(init!.signal!.reason)))) as typeof fetch, 20);
  await assert.rejects(sf.list("deals"), { status: 504, message: "Snowflake took too long to answer." });
  const partway = createSnowflake(cfg, key, (async (_url: string, init: RequestInit) => new Response(new ReadableStream({ start: (c) => init.signal!.addEventListener("abort", () => c.error(init.signal!.reason)) }))) as typeof fetch, 20);
  await assert.rejects(partway.list("deals"), { status: 504 });
  const down = createSnowflake(cfg, key, (async () => { throw new TypeError("fetch failed"); }) as typeof fetch, 20);
  await assert.rejects(down.list("deals"), { message: "fetch failed" });
});
