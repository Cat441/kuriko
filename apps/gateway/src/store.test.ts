import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SDK } from "./store.ts";

/** The browser SDK, loaded against a store of `n` records that answers a page at a time, as the gateway does. */
async function sdkOver(n: number) {
  const all = Array.from({ length: n }, (_, i) => ({ id: `r_${String(i).padStart(12, "0")}`, n: i }));
  const asked: URLSearchParams[] = [];
  globalThis.fetch = (async (url: string) => {
    const q = new URL(url).searchParams;
    asked.push(q);
    const from = Number(q.get("after") ?? 0);
    const limit = Math.min(500, Number(q.get("limit") ?? 100));
    const records = all.slice(from, from + limit);
    const next = from + limit < all.length ? String(from + limit) : undefined;
    return new Response(JSON.stringify({ records, ...(next && { next }) }), { status: 200 });
  }) as typeof fetch;
  const dir = mkdtempSync(join(tmpdir(), "kuriko-sdk-"));
  const file = join(dir, `sdk-${n}.js`);
  writeFileSync(file, SDK.replace("__KURIKO_WEB__", '"https://kuriko.test"').replace("__KURIKO_GATEWAY__", '"https://gw.kuriko.test"'));
  const { kuriko } = await import(pathToFileURL(file).href);
  return { items: kuriko.collection("items"), asked };
}

test("list() gives every record, a page at a time, without the tool paging", async () => {
  const { items, asked } = await sdkOver(1234);
  const records = await items.list({ where: { done: false }, order: "-updatedAt" });
  assert.equal(records.length, 1234);
  assert.deepEqual(records.map((r: { n: number }) => r.n), Array.from({ length: 1234 }, (_, i) => i));
  assert.deepEqual(asked.map((q) => q.get("limit")), ["500", "500", "500"]);
  // The query goes with every page, not just the first.
  assert.ok(asked.every((q) => q.get("order") === "-updatedAt" && q.get("where") === '{"done":false}'));
});

test("list({ limit }) gives that many, even past one page", async () => {
  const { items, asked } = await sdkOver(1234);
  assert.equal((await items.list({ limit: 20 })).length, 20);
  assert.equal(asked.length, 1);
  assert.equal((await items.list({ limit: 600 })).length, 600);
  assert.deepEqual(asked.slice(1).map((q) => q.get("limit")), ["500", "100"]);
});

test("list() stops at 10,000 and says so; page() reads on", async () => {
  const { items } = await sdkOver(10_250);
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (m: string) => warned.push(m);
  try {
    assert.equal((await items.list()).length, 10_000);
  } finally {
    console.warn = warn;
  }
  assert.match(warned.join(), /more than 10000 matching records.*page\(\)/);
  const first = await items.page({ limit: 500 });
  assert.equal(first.records.length, 500);
  assert.equal((await items.page({ limit: 500, after: first.next })).records[0].n, 500);
});
