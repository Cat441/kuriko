import { test } from "node:test";
import assert from "node:assert/strict";
import { createBigQuery, toRow } from "./bigquery.ts";

test("BigQuery cells become plain values: numbers, exact decimals, times, records, repeated fields", () => {
  const fields = [
    { name: "id", type: "INTEGER" }, { name: "big", type: "INT64" }, { name: "amount", type: "NUMERIC" }, { name: "ok", type: "BOOLEAN" },
    { name: "at", type: "TIMESTAMP" }, { name: "tags", type: "STRING", mode: "REPEATED" as const },
    { name: "owner", type: "RECORD", fields: [{ name: "email", type: "STRING" }] }, { name: "missing", type: "STRING" },
  ];
  const row = toRow(fields, [
    { v: "42" }, { v: "9007199254740993" }, { v: "12.30" }, { v: "true" }, { v: "1731400000000000" },
    { v: [{ v: "a" }, { v: "b" }] }, { v: { f: [{ v: "ana@acme.com" }] } }, { v: null },
  ]);
  assert.deepEqual(row, { id: 42, big: "9007199254740993", amount: "12.30", ok: true, at: "2024-11-12T08:26:40.000Z", tags: ["a", "b"], owner: { email: "ana@acme.com" }, missing: null });
});

const table = (type = "TABLE") => Response.json({ type, schema: { fields: [{ name: "name", type: "STRING" }, { name: "rep", type: "STRING" }] } });

test("with no row rule, reads a table's rows without a query (free); a dataset Kuriko can't read yet says how to fix it", async () => {
  const calls: string[] = [];
  const bq = createBigQuery(async (url) => {
    calls.push(new URL(url).pathname + new URL(url).search);
    if (url.includes("/secret/")) return new Response(JSON.stringify({ error: { message: "denied" } }), { status: 403 });
    if (url.endsWith("/tables/deals")) return table();
    return Response.json({ rows: [{ f: [{ v: "Northwind" }, { v: "ana@acme.com" }] }] });
  }, "kuriko-1");
  assert.deepEqual(await bq.list("acme-data", "sales", "deals"), [{ name: "Northwind", rep: "ana@acme.com" }]);
  assert.ok(calls[1]!.startsWith("/bigquery/v2/projects/acme-data/datasets/sales/tables/deals/data?maxResults=10000"));
  await assert.rejects(bq.list("acme-data", "secret", "t"), /kuriko policy plan shows the Terraform/);
  await assert.rejects(bq.list("acme-data", "sales", "deals`; drop"), /isn't a BigQuery table name/);
});

test("a row rule filters in BigQuery: a query in the install's project, values as parameters, waiting for slow jobs", async () => {
  const bodies: Record<string, unknown>[] = [];
  const paths: string[] = [];
  const bq = createBigQuery(async (url, init) => {
    paths.push(new URL(url).pathname);
    if (url.endsWith("/tables/deals")) return table();
    if (init?.body) {
      bodies.push(JSON.parse(String(init.body)));
      return Response.json({ jobComplete: false, jobReference: { projectId: "kuriko-1", jobId: "j1", location: "EU" } });
    }
    return Response.json({ jobComplete: true, schema: { fields: [{ name: "name", type: "STRING" }] }, rows: [{ f: [{ v: "Northwind" }] }] });
  }, "kuriko-1");
  const rows = await bq.list("acme-data", "sales", "deals", [{ rep: { any: ["ana@acme.com"], fold: true }, stage: { any: ["won", "lost"], fold: false } }]);
  assert.deepEqual(rows, [{ name: "Northwind" }]);
  assert.equal(paths[1], "/bigquery/v2/projects/kuriko-1/queries");
  assert.equal(paths[2], "/bigquery/v2/projects/kuriko-1/queries/j1");
  const q = bodies[0]!;
  assert.equal(q.query, "SELECT * FROM `acme-data.sales.deals` WHERE (LOWER(CAST(`rep` AS STRING)) IN UNNEST(@p0) AND CAST(`stage` AS STRING) IN UNNEST(@p1)) LIMIT 10000");
  assert.deepEqual((q.queryParameters as { parameterValue: unknown }[]).map((p) => p.parameterValue), [
    { arrayValues: [{ value: "ana@acme.com" }] },
    { arrayValues: [{ value: "won" }, { value: "lost" }] },
  ]);
  await assert.rejects(bq.list("acme-data", "sales", "deals", [{ "rep`) OR TRUE --": { any: ["x"], fold: false } }]), /isn't a BigQuery column name/);
});

test("views are read with a query (they have no stored rows to list)", async () => {
  let query = "";
  const bq = createBigQuery(async (url, init) => {
    if (url.endsWith("/tables/open_deals")) return table("VIEW");
    query = (JSON.parse(String(init?.body)) as { query: string }).query;
    return Response.json({ jobComplete: true, schema: { fields: [] }, rows: [] });
  }, "kuriko-1");
  await bq.list("acme-data", "sales", "open_deals");
  assert.equal(query, "SELECT * FROM `acme-data.sales.open_deals` LIMIT 10000");
});

test("follows BigQuery's pages until the table runs out or the limit is reached", async () => {
  const urls: URL[] = [];
  const page = (names: string[], pageToken?: string) => Response.json({ rows: names.map((n) => ({ f: [{ v: n }, { v: "ana@acme.com" }] })), ...(pageToken ? { pageToken } : {}) });
  const bq = createBigQuery(async (url) => {
    const u = new URL(url);
    if (url.endsWith("/tables/deals")) return table();
    urls.push(u);
    const token = u.searchParams.get("pageToken");
    return !token ? page(["a", "b"], "t2") : token === "t2" ? page(["c", "d"], "t3") : page(["e"]);
  }, "kuriko-1");
  assert.deepEqual((await bq.list("acme-data", "sales", "deals")).map((r) => r.name), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(urls.map((u) => u.searchParams.get("pageToken")), [null, "t2", "t3"]);

  urls.length = 0;
  assert.deepEqual((await bq.list("acme-data", "sales", "deals", null, 3)).map((r) => r.name), ["a", "b", "c"]);
  assert.deepEqual(urls.map((u) => u.searchParams.get("maxResults")), ["3", "1"], "asks only for what's still needed");
});

test("a query's results are read page by page too", async () => {
  const tokens: (string | null)[] = [];
  const rows = (names: string[]) => names.map((n) => ({ f: [{ v: n }] }));
  const fields = { fields: [{ name: "name", type: "STRING" }] };
  const bq = createBigQuery(async (url, init) => {
    if (url.endsWith("/tables/deals")) return table();
    if (init?.body) return Response.json({ jobComplete: true, jobReference: { projectId: "kuriko-1", jobId: "j1" }, schema: fields, rows: rows(["a"]), pageToken: "p2" });
    const token = new URL(url).searchParams.get("pageToken");
    tokens.push(token);
    return Response.json({ jobComplete: true, schema: fields, rows: rows(token === "p2" ? ["b"] : ["c"]), ...(token === "p2" ? { pageToken: "p3" } : {}) });
  }, "kuriko-1");
  const got = await bq.list("acme-data", "sales", "deals", [{ rep: { any: ["ana@acme.com"], fold: true } }]);
  assert.deepEqual(got.map((r) => r.name), ["a", "b", "c"]);
  assert.deepEqual(tokens, ["p2", "p3"]);
});

test("a request BigQuery never answers, or stops answering partway, ends with a plain message", async (t) => {
  // AbortSignal.timeout doesn't keep the process alive on its own.
  const alive = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(alive));
  const bq = createBigQuery((_url: string, init?: RequestInit) => new Promise<Response>((_, no) => init!.signal!.addEventListener("abort", () => no(init!.signal!.reason))), "kuriko-1", 20);
  await assert.rejects(bq.list("acme-data", "sales", "deals"), { status: 504, message: /BigQuery took too long to answer for table acme-data\.sales\.deals/ });
  const partway = createBigQuery(async (_url, init) => new Response(new ReadableStream({ start: (c) => init!.signal!.addEventListener("abort", () => c.error(init!.signal!.reason)) })), "kuriko-1", 20);
  await assert.rejects(partway.list("acme-data", "sales", "deals"), { status: 504 });
  const down = createBigQuery(async () => { throw new TypeError("fetch failed"); }, "kuriko-1", 20);
  await assert.rejects(down.list("acme-data", "sales", "deals"), { message: "fetch failed" });
});
