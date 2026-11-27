// The gateway's and kuriko-web's database roles hold exactly what their specs list: no table
// privilege beyond it, and serial ids only on the tables they add rows to.
// Needs `npm run dev:up` (Postgres). Uses its own throwaway database and roles.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { GATEWAY_ROLE, WEB_ROLE, applyGatewayRole, applyWebRole, connect, migrate, type Sql } from "@kuriko/db";

const PG = "postgres://kuriko:kuriko@localhost:54329";
const PRIVILEGES = ["select", "insert", "update", "delete"] as const;
const suffix = randomBytes(4).toString("hex");
const roles = { gateway: `kuriko_gateway_roles_${suffix}`, web: `kuriko_web_roles_${suffix}` };
const url = (role: string) => `postgres://${role}:${randomBytes(18).toString("hex")}@/kuriko?host=/cloudsql/x`;

let admin: Sql;
let sql: Sql;
let dbName: string;

before(async () => {
  dbName = `kuriko_test_${suffix}`;
  admin = connect(`${PG}/kuriko`, { max: 1 });
  await admin.unsafe(`create database ${dbName}`);
  sql = connect(`${PG}/${dbName}`);
  await migrate(sql);
  await applyGatewayRole(sql, url(roles.gateway));
  await applyWebRole(sql, url(roles.web), []);
});

after(async () => {
  await sql.end();
  await admin.unsafe(`drop database ${dbName} with (force)`);
  for (const r of Object.values(roles)) await admin.unsafe(`drop role if exists ${r}`);
  await admin.end();
});

/** Every table-level privilege a role holds, as "table:privilege". */
async function held(role: string) {
  const rows = await sql<{ t: string; p: string }[]>`
    select t.table_name as t, p.p from information_schema.tables t
    cross join unnest(${PRIVILEGES as unknown as string[]}::text[]) as p(p)
    where t.table_schema = 'public' and has_table_privilege(${role}, quote_ident(t.table_name), p.p)`;
  return rows.map((r) => `${r.t}:${r.p}`).sort();
}

/** What a spec says, for the tables this database has. */
async function listed(spec: typeof GATEWAY_ROLE) {
  const present = new Set((await sql<{ t: string }[]>`select table_name as t from information_schema.tables where table_schema = 'public'`).map((r) => r.t));
  return Object.entries(spec.tables).filter(([t]) => present.has(t)).flatMap(([t, ps]) => ps.map((p) => `${t}:${p}`)).sort();
}

for (const [who, spec] of [["gateway", GATEWAY_ROLE], ["web", WEB_ROLE]] as const) {
  test(`${who}: exactly the table privileges its spec lists, nothing more`, async () => {
    assert.deepEqual(await held(roles[who]), await listed(spec));
  });

  test(`${who}: serial ids only on the tables it adds rows to`, async () => {
    const seqs = await sql<{ seq: string; table: string; usable: boolean }[]>`
      select s.relname as seq, t.relname as table, has_sequence_privilege(${roles[who]}, s.oid, 'usage') as usable
      from pg_class s
      join pg_depend d on d.objid = s.oid and d.deptype in ('a', 'i')
      join pg_class t on t.oid = d.refobjid
      where s.relkind = 'S' and t.relnamespace = 'public'::regnamespace`;
    assert.ok(seqs.length > 0, "the schema has serial ids to check");
    for (const s of seqs) assert.equal(s.usable, !!spec.tables[s.table]?.includes("insert"), `${s.seq} (${s.table})`);
  });
}
