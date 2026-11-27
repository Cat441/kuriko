import { test } from "node:test";
import assert from "node:assert/strict";
import type { Sql } from "@kuriko/db";
import { createActivity } from "./activity.ts";
import type { ActivityDelta } from "@kuriko/db";

/** Stands in for Postgres: answers the analytics setting, and keeps what's written (or fails to). */
function fakeSql(o: { setting?: string; fail?: () => boolean } = {}) {
  const written: (Omit<ActivityDelta, "firstAt" | "lastAt"> & { firstAt: string; lastAt: string })[][] = [];
  const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    if (text.includes("from policy_settings")) return Promise.resolve(o.setting ? [{ value: o.setting }] : []);
    if (text.includes("insert into tool_activity")) {
      if (o.fail?.()) return Promise.reject(new Error("db down"));
      written.push((values[0] as { rows: (typeof written)[number] }).rows);
      return Promise.resolve([]);
    }
    throw new Error(`unexpected query: ${text}`);
  }) as unknown as Sql;
  (sql as unknown as { json: (v: unknown) => unknown }).json = (rows) => ({ rows });
  return { sql, written };
}

const at = (iso: string) => () => new Date(iso);

test("many requests in one minute count as one minute; opens and changes add up per person and day", async () => {
  let now = "2026-11-20T10:00:05Z";
  const { sql, written } = fakeSql();
  const a = createActivity(sql, { flushMs: 3_600_000, now: () => new Date(now), log: () => {} });
  a.note("crm", "Ana@X.co", "open");
  a.note("crm", "ana@x.co", "seen");
  a.note("crm", "ana@x.co", "action");
  now = "2026-11-20T10:01:30Z";
  a.note("crm", "ana@x.co", "seen");
  a.note("crm", "ben@x.co", "denied");
  await a.stop();
  // Times go to Postgres as ISO strings.
  assert.deepEqual(written.flat(), [
    { toolId: "crm", email: "ana@x.co", day: "2026-11-20", opens: 1, actions: 1, minutes: 2, denied: 0, firstAt: "2026-11-20T10:00:05.000Z", lastAt: "2026-11-20T10:01:30.000Z" },
    { toolId: "crm", email: "ben@x.co", day: "2026-11-20", opens: 0, actions: 0, minutes: 0, denied: 1, firstAt: "2026-11-20T10:01:30.000Z", lastAt: "2026-11-20T10:01:30.000Z" },
  ]);
});

test("a minute that spans a flush still counts once, and a new day is a new row", async () => {
  let now = "2026-11-20T23:59:10Z";
  const { sql, written } = fakeSql();
  const a = createActivity(sql, { flushMs: 3_600_000, now: () => new Date(now), log: () => {} });
  a.note("crm", "ana@x.co", "seen");
  await a.flush();
  now = "2026-11-20T23:59:40Z";
  a.note("crm", "ana@x.co", "seen");
  now = "2026-11-21T00:00:10Z";
  a.note("crm", "ana@x.co", "seen");
  await a.stop();
  assert.deepEqual(written.flat().map((r) => [r.day, r.minutes]), [["2026-11-20", 1], ["2026-11-20", 0], ["2026-11-21", 1]]);
});

test("if Postgres is away, the counts wait for the next flush instead of being lost", async () => {
  let down = true;
  const { sql, written } = fakeSql({ fail: () => down });
  const logs: string[] = [];
  const a = createActivity(sql, { flushMs: 3_600_000, now: at("2026-11-20T10:00:00Z"), log: (m) => logs.push(m) });
  a.note("crm", "ana@x.co", "open");
  await a.flush();
  assert.equal(written.length, 0);
  assert.match(logs[0]!, /will try again/);
  a.note("crm", "ana@x.co", "open");
  down = false;
  await a.stop();
  assert.equal(written.flat()[0]!.opens, 2);
});

test("policy.yaml's analytics: off writes nothing", async () => {
  const { sql, written } = fakeSql({ setting: "off" });
  const a = createActivity(sql, { flushMs: 3_600_000, now: at("2026-11-20T10:00:00Z"), log: () => {} });
  a.note("crm", "ana@x.co", "open");
  await a.flush();
  a.note("crm", "ana@x.co", "open");
  await a.stop();
  assert.deepEqual(written, []);
});
