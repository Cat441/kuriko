// Kuriko's admin pages against the running web app and Keycloak. Being an admin comes only from SSO,
// checked again through the IdP on every admin page load. Needs `npm run dev:up` and `npm run dev:web`.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import postgres from "postgres";
import { Jar, KC, WEB, kcAdmin, ssoSignIn } from "./helpers.ts";

const sql = postgres(process.env.DATABASE_URL ?? "postgres://kuriko:kuriko@localhost:54329/kuriko", { onnotice: () => {} });
after(() => sql.end());

const PAGES = ["/admin", "/admin/people", "/admin/access", "/admin/data", "/admin/requests", "/admin/install", "/admin/tools"];

async function signedIn(username: string) {
  const jar = new Jar();
  await ssoSignIn(jar, { username });
  return jar;
}

/** Opens an admin page like a browser would, through its check, and says where it ended up. */
async function open(jar: Jar, path: string) {
  const hops: string[] = [];
  const r = await jar.follow(`${WEB}${path}`, {}, (next) => {
    hops.push(next);
    return false;
  });
  return { status: r.res.status, url: r.url, html: await r.res.text(), hops };
}

const sessionsOf = async (email: string) =>
  (await sql<{ n: number }[]>`select count(*)::int as n from session s join "user" u on u.id = s."userId" where u.email = ${email}`)[0]!.n;

describe("admin pages", () => {
  test("an admin gets every page, each after its own silent round trip through the IdP", async () => {
    const jar = await signedIn("tariq");
    for (const path of PAGES) {
      const r = await open(jar, path);
      assert.equal(r.status, 200, `${path}: ${r.status}`);
      assert.ok(r.hops.some((h) => h.startsWith(`${KC}/`) && new URL(h).searchParams.get("prompt") === "none"), `${path} didn't go through the IdP silently`);
      assert.equal(new URL(r.url).pathname, path);
      assert.ok(new URL(r.url).searchParams.has("check"));
      assert.match(r.html, /aria-current="page"/);
    }
  });

  test("builders and viewers get the same answer as a missing page", async () => {
    for (const who of ["dan", "priya"]) {
      const jar = await signedIn(who);
      for (const path of ["/admin", "/admin/people"]) assert.equal((await open(jar, path)).status, 404, `${who} ${path}`);
      assert.doesNotMatch(await (await jar.fetch(`${WEB}/`)).text(), /href="\/admin"/); // no link either
    }
  });

  test("signed out, an admin page goes to sign-in and comes back to it", async () => {
    const r = await new Jar().fetch(`${WEB}/admin/people`);
    assert.ok(r.status >= 300 && r.status < 400);
    assert.match(r.headers.get("location") ?? "", /\/sign-in\?next=%2Fadmin%2Fpeople/);
  });

  test("a check works once, only for its own person and page, and page loads don't pile up sessions", async () => {
    const jar = await signedIn("tariq");
    const first = await open(jar, "/admin");
    const before = await sessionsOf("tariq@kuriko.test");
    for (let i = 0; i < 3; i++) assert.equal((await open(jar, "/admin")).status, 200);
    assert.equal(await sessionsOf("tariq@kuriko.test"), before, "each check should revoke the session that started it");

    // Used up: the page asks to check again rather than going through the IdP by itself.
    const replay = await jar.fetch(first.url);
    assert.equal(replay.status, 200);
    assert.match(await replay.text(), /Check your admin access again/);

    // Someone else's check, or the same check on another page, is no good either.
    const fresh = await open(jar, "/admin");
    const id = new URL(fresh.url).searchParams.get("check")!;
    await sql`update admin_checks set used_at = null where id = ${id}`; // as if it hadn't been used yet
    assert.match(await (await jar.fetch(`${WEB}/admin/people?check=${id}`)).text(), /Check your admin access again/);
    const dan = await signedIn("dan");
    assert.match(await (await dan.fetch(`${WEB}/admin?check=${id}`)).text(), /Check your admin access again/);
  });

  test("the check only ever sends people back to an admin page", async () => {
    const jar = await signedIn("tariq");
    for (const to of ["https://evil.example/admin", "//evil.example/admin", "/tools/x", "/admin/nope"])
      assert.equal((await jar.fetch(`${WEB}/admin/check?to=${encodeURIComponent(to)}`)).status, 404, to);
  });

  test("taken out of the admin group at the IdP: the very next admin page load is refused, with no sign-out", async () => {
    const jar = await signedIn("tariq");
    assert.equal((await open(jar, "/admin")).status, 200);
    const kc = await kcAdmin();
    const user = await kc.id("users", "tariq");
    const admins = await kc.id("groups", "kuriko-admins");
    await kc.api(`/users/${user}/groups/${admins}`, { method: "DELETE" });
    try {
      assert.equal((await open(jar, "/admin")).status, 404);
    } finally {
      await kc.api(`/users/${user}/groups/${admins}`, { method: "PUT" });
    }
    assert.equal((await open(jar, "/admin")).status, 200); // and back again, as soon as they're added
  });

  test("view as shows exactly what policy gives that person", async () => {
    const jar = await signedIn("tariq");
    const r = await open(jar, `/admin/access?as=${encodeURIComponent("priya@kuriko.test")}`);
    assert.equal(r.status, 200);
    assert.equal(new URL(r.url).searchParams.get("as"), "priya@kuriko.test"); // kept across the round trip
    assert.match(r.html, /data-testid="view-as"/);
    assert.match(r.html, /Viewer/);
    assert.ok((r.html.match(/data-lit="true"/g) ?? []).length >= 1);
    assert.ok((r.html.match(/data-lit="false"/g) ?? []).length >= 1);
  });

  test("a pending request shows the policy.yaml entry that would grant it", async () => {
    const [row] = await sql<{ id: string }[]>`
      insert into access_requests (requester, connector_id, resource, access, reason)
      values ('priya@kuriko.test', 'demo-db', 'invoices', 'read', 'Refund checks') returning id::text`;
    const id = row!.id;
    try {
      const r = await open(await signedIn("tariq"), "/admin/requests");
      assert.match(r.html, /Refund checks/);
      assert.match(r.html, /connector: demo-db\n {4}resources: \[invoices\]\n {4}access: read/);
    } finally {
      await sql`delete from access_requests where id = ${id}::bigint`;
    }
  });
});
