// Handing out tool addresses when two tools ask at once: each gets its own, and failures that
// aren't a race are reported at once instead of retried.
// Needs `npm run dev:up` (Postgres). Uses its own throwaway database.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { CloudAdapter } from "@kuriko/adapter-core";
import { connect, getTool, migrate, upsertTool, type Sql, type Tool } from "@kuriko/db";
import { NoAddressLeft, toolOrigin } from "../../apps/gateway/src/origins.ts";

const PG = "postgres://kuriko:kuriko@localhost:54329";
const GATEWAY = "https://gw.kuriko.test";
let admin: Sql;
let sql: Sql;
let dbName: string;

before(async () => {
  dbName = `kuriko_test_${randomBytes(4).toString("hex")}`;
  admin = connect(`${PG}/kuriko`, { max: 1 });
  await admin.unsafe(`create database ${dbName}`);
  sql = connect(`${PG}/${dbName}`);
  await migrate(sql);
});

after(async () => {
  await sql.end();
  await admin.unsafe(`drop database ${dbName} with (force)`);
  await admin.end();
});

const tag = (n: number) => `t-${n.toString(16).padStart(8, "0")}`;

/** A pool of addresses; `free` answers from what it was told was taken, or from a stale view. */
function pool(free: (taken: ReadonlySet<string>, call: number) => string | null) {
  let calls = 0;
  const cloud = { addresses: { free: (taken: ReadonlySet<string>) => free(taken, calls++), origin: (_gw: string, t: string) => `https://${t}.tools.kuriko.test` } };
  return { cloud: cloud as unknown as CloudAdapter, calls: () => calls };
}
const firstFree = (taken: ReadonlySet<string>) => [1, 2, 3, 4].map(tag).find((t) => !taken.has(t)) ?? null;

async function newTool(id: string): Promise<Tool> {
  await upsertTool(sql, { id, kind: "app", name: id, description: "", ownerEmail: "ana@kuriko.test", needs: [] });
  return (await getTool(sql, id))!;
}

test("two tools asking at once each get their own address: the one that loses the race asks again", async () => {
  const [a, b] = await Promise.all([newTool("race-a"), newTool("race-b")]);
  // Both see the pool before either has claimed: the same address looks free to both.
  const p = pool((taken, call) => (call < 2 ? tag(1) : firstFree(taken)));
  const [oa, ob] = await Promise.all([toolOrigin(sql, p.cloud, GATEWAY, a), toolOrigin(sql, p.cloud, GATEWAY, b)]);
  assert.notEqual(oa, ob);
  assert.deepEqual([oa, ob].sort(), [`https://${tag(1)}.tools.kuriko.test`, `https://${tag(2)}.tools.kuriko.test`]);
  assert.equal(p.calls(), 3, "one more look at the pool, for the loser");
  // What each was given is kept, and asking again gives the same address without the pool.
  assert.equal((await getTool(sql, "race-a"))!.origin, oa);
  const again = pool(() => assert.fail("a tool with an address doesn't take another"));
  assert.equal(await toolOrigin(sql, again.cloud, GATEWAY, (await getTool(sql, "race-a"))!), oa);
});

test("a pool that keeps offering a taken address gives up after a few tries, with the database's error", async () => {
  await newTool("holder");
  await toolOrigin(sql, pool(() => tag(9)).cloud, GATEWAY, (await getTool(sql, "holder"))!);
  const p = pool(() => tag(9));
  await assert.rejects(toolOrigin(sql, p.cloud, GATEWAY, await newTool("stuck")), { code: "23505" });
  assert.equal(p.calls(), 6);
});

test("anything other than losing a race fails at once, not after retries", async () => {
  const p = pool(firstFree);
  const ghost = { id: "ghost", originTag: null, origin: null } as unknown as Tool;
  await assert.rejects(toolOrigin(sql, p.cloud, GATEWAY, ghost), /No tool "ghost"/);
  assert.equal(p.calls(), 1);
});

test("no addresses left says so", async () => {
  await assert.rejects(toolOrigin(sql, pool(() => null).cloud, GATEWAY, await newTool("late")), NoAddressLeft);
});
