// Feature requests and bug reports, against real Postgres: numbering, the timeline, votes and
// unread. Needs `npm run dev:up`. Uses its own throwaway database, so it never touches dev data.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { addIssueEvent, applyWebRole, connect, getIssue, listIssues, markIssueRead, migrate, openIssue, setIssueLabels, setIssueVote, unreadIssues, upsertTool, type Sql } from "@kuriko/db";

const PG = "postgres://kuriko:kuriko@localhost:54329";
let admin: Sql;
/** The owner, for setting up. */
let owner: Sql;
/** kuriko-web's own role, which is who reads and writes issues (packages/db roles.ts). */
let sql: Sql;
const WEB_ROLE = "kuriko_web_test";
const WEB_PASSWORD = randomBytes(18).toString("hex");
let dbName: string;

const OWNER = "owner@kuriko.test";
const ANA = "ana@kuriko.test";
const BO = "bo@kuriko.test";

before(async () => {
  dbName = `kuriko_test_${randomBytes(4).toString("hex")}`;
  admin = connect(`${PG}/kuriko`, { max: 1 });
  await admin.unsafe(`create database ${dbName}`);
  owner = connect(`${PG}/${dbName}`);
  await migrate(owner);
  for (const id of ["deals", "other"]) await upsertTool(owner, { id, kind: "app", name: id, description: "", ownerEmail: OWNER, needs: [] });
  await applyWebRole(owner, `postgres://${WEB_ROLE}:${WEB_PASSWORD}@/kuriko`, []);
  sql = connect(`postgres://${WEB_ROLE}:${WEB_PASSWORD}@localhost:54329/${dbName}`);
});

after(async () => {
  await sql?.end();
  await owner?.end();
  await admin?.unsafe(`drop database if exists ${dbName} with (force)`);
  await admin?.end();
});

test("numbers run per tool, across both kinds, even when opened at once", async () => {
  const opened = await Promise.all(
    Array.from({ length: 6 }, (_, i) => openIssue(sql, "deals", { kind: i % 2 ? "bug" : "feature", title: `Issue ${i}`, body: "", labels: [], author: ANA })),
  );
  assert.deepEqual([...opened].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
  assert.equal(await openIssue(sql, "other", { kind: "bug", title: "Elsewhere", body: "", labels: ["bug"], author: ANA }), 1);
  const features = await listIssues(sql, "deals", "feature", ANA);
  assert.equal(features.length, 3);
  assert.ok(features.every((f) => f.kind === "feature"));
  assert.deepEqual(features.map((f) => f.number), [...features.map((f) => f.number)].sort((a, b) => b - a), "newest first");
});

test("the author votes for and has read what they open; others see it unread", async () => {
  const n = await openIssue(sql, "deals", { kind: "feature", title: "Export to CSV", body: "Monday review", labels: ["enhancement"], author: ANA });
  const mine = (await getIssue(sql, "deals", n, ANA))!;
  assert.equal(mine.votes, 1);
  assert.equal(mine.voted, true);
  assert.equal(mine.unread, false);
  assert.equal(mine.body, "Monday review");
  assert.equal((await getIssue(sql, "deals", n, OWNER))!.unread, true);
  assert.equal(await getIssue(sql, "deals", 999, ANA), null);
});

test("comments and closing make a timeline, and come back unread to everyone else", async () => {
  const n = await openIssue(sql, "deals", { kind: "bug", title: "Totals off after midnight", body: "", labels: ["bug"], author: ANA });
  await markIssueRead(sql, "deals", n, OWNER);
  assert.equal((await getIssue(sql, "deals", n, OWNER))!.unread, false);

  assert.equal(await addIssueEvent(sql, "deals", n, { kind: "comment", author: BO, body: "Same here" }), true);
  assert.equal((await getIssue(sql, "deals", n, OWNER))!.unread, true, "a comment from someone else");
  assert.equal((await getIssue(sql, "deals", n, BO))!.unread, false, "your own comment");

  await addIssueEvent(sql, "deals", n, { kind: "closed", author: OWNER });
  await addIssueEvent(sql, "deals", n, { kind: "closed", author: OWNER }); // already closed: nothing new
  const i = (await getIssue(sql, "deals", n, ANA))!;
  assert.equal(i.open, false);
  assert.equal(i.comments, 1);
  assert.deepEqual(i.events.map((e) => [e.kind, e.author, e.body]), [["comment", BO, "Same here"], ["closed", OWNER, null]]);

  await addIssueEvent(sql, "deals", n, { kind: "reopened", author: ANA });
  assert.equal((await getIssue(sql, "deals", n, ANA))!.open, true);
  assert.equal(await addIssueEvent(sql, "deals", 999, { kind: "comment", author: BO, body: "?" }), false);
});

test("a comment needs a body; other events can't have one", async () => {
  const n = await openIssue(sql, "deals", { kind: "bug", title: "Constraint", body: "", labels: [], author: ANA });
  await assert.rejects(sql`insert into tool_issue_events (tool_id, number, kind, author) values ('deals', ${n}, 'comment', ${ANA})`);
  await assert.rejects(sql`insert into tool_issue_events (tool_id, number, kind, author, body) values ('deals', ${n}, 'closed', ${ANA}, 'x')`);
});

test("votes: one per person, and taken back", async () => {
  const n = await openIssue(sql, "deals", { kind: "feature", title: "Slack alert", body: "", labels: [], author: ANA });
  await setIssueVote(sql, "deals", n, BO, true);
  await setIssueVote(sql, "deals", n, BO, true);
  assert.equal((await getIssue(sql, "deals", n, BO))!.votes, 2);
  await setIssueVote(sql, "deals", n, ANA, false);
  const i = (await getIssue(sql, "deals", n, ANA))!;
  assert.equal(i.votes, 1);
  assert.equal(i.voted, false);
});

test("labels are replaced as a set; voting and labelling don't make an issue unread", async () => {
  const n = await openIssue(sql, "deals", { kind: "feature", title: "Filter by owner", body: "", labels: ["enhancement"], author: ANA });
  await setIssueLabels(sql, "deals", n, ["enhancement", "ui"]);
  await setIssueVote(sql, "deals", n, BO, true);
  const i = (await getIssue(sql, "deals", n, ANA))!;
  assert.deepEqual(i.labels, ["enhancement", "ui"]);
  assert.equal(i.unread, false);
});

test("unread counts open issues of each kind, and reading clears them", async () => {
  await owner`delete from tool_issues where tool_id = 'other'`; // kuriko-web can't delete issues; only the owner can
  const a = await openIssue(sql, "other", { kind: "feature", title: "A", body: "", labels: [], author: ANA });
  const b = await openIssue(sql, "other", { kind: "bug", title: "B", body: "", labels: [], author: ANA });
  await openIssue(sql, "other", { kind: "bug", title: "C", body: "", labels: [], author: OWNER });
  assert.deepEqual(await unreadIssues(sql, "other", OWNER), { feature: 1, bug: 1 });
  await markIssueRead(sql, "other", a, OWNER);
  await addIssueEvent(sql, "other", b, { kind: "closed", author: ANA });
  assert.deepEqual(await unreadIssues(sql, "other", OWNER), { feature: 0, bug: 0 }, "read, and closed ones don't count");
});
