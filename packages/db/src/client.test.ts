import { test } from "node:test";
import assert from "node:assert/strict";
import { open } from "./client.ts";

test("a Unix-socket URL connects through the socket", async () => {
  const sql = open("postgres://kuriko:p%40ss@/kuriko?host=/cloudsql/proj:europe-west2:kuriko&sslmode=disable");
  assert.equal(sql.options.path, "/cloudsql/proj:europe-west2:kuriko/.s.PGSQL.5432");
  assert.equal(sql.options.database, "kuriko");
  assert.equal(sql.options.user, "kuriko");
  assert.equal(sql.options.pass, "p@ss");
  await sql.end();
});

test("an ordinary URL is left alone", async () => {
  const sql = open("postgres://u:p@db.internal:6543/app");
  assert.deepEqual(sql.options.host, ["db.internal"]);
  assert.deepEqual(sql.options.port, [6543]);
  assert.equal(sql.options.path, false);
  await sql.end();
});

test("an invalid URL never appears in the error", () => {
  assert.throws(() => open("postgres://kuriko:secret-pw@/kuriko"), (e: Error) => !e.message.includes("secret-pw"));
});
