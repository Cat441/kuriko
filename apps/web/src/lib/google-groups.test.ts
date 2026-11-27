import { test } from "node:test";
import assert from "node:assert/strict";
import { googleDirectoryGroups, googleGroupMembers, googleWorkspaceGroups } from "./google-groups.ts";

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const member = (id: string) => ({ preferredMemberKey: [{ id }] });

/** A fake Workspace: group email → pages of members. Answers only the calls Groups Reader allows. */
function workspace(groups: Record<string, ReturnType<typeof member>[][]>) {
  const calls: URL[] = [];
  const fakeFetch = (async (u: URL) => {
    calls.push(u);
    if (u.pathname === "/v1/groups:lookup") {
      const key = u.searchParams.get("groupKey.id")!;
      return key in groups ? reply({ name: `groups/${key}` }) : reply({ error: { message: "not found" } }, 404);
    }
    const m = /^\/v1\/groups\/(.+)\/memberships:searchTransitiveMemberships$/.exec(u.pathname);
    if (!m) return reply({ error: { message: "Insufficient permissions to retrieve memberships." } }, 403);
    const pages = groups[decodeURIComponent(m[1]!)]!;
    const i = Number(u.searchParams.get("pageToken") ?? 0);
    return reply({ memberships: pages[i], ...(i + 1 < pages.length ? { nextPageToken: String(i + 1) } : {}) });
  }) as typeof globalThis.fetch;
  return { calls, lookup: googleWorkspaceGroups({ getToken: async () => "t", fetch: fakeFetch }), members: googleGroupMembers({ getToken: async () => "t", fetch: fakeFetch }) };
}

test("returns the policy groups the person is in, checking every page of members", async () => {
  const { lookup } = workspace({
    "kuriko-builders@co.com": [[member("maya@co.com")], [member("Dan@co.com")]],
    "kuriko-admins@co.com": [[member("tariq@co.com")]],
    "sales@co.com": [[member("dan@co.com")]],
  });
  assert.deepEqual(await lookup("dan@co.com", ["Kuriko-Builders@co.com", "kuriko-admins@co.com", "sales@co.com"]), ["kuriko-builders@co.com", "sales@co.com"]);
});

test("only asks about groups policy names, and ignores ones Workspace doesn't have", async () => {
  const { lookup, calls } = workspace({ "kuriko-builders@co.com": [[member("dan@co.com")]] });
  assert.deepEqual(await lookup("dan@co.com", ["kuriko-builders@co.com", "deleted@co.com", "sales-team"]), ["kuriko-builders@co.com"]);
  const asked = calls.filter((u) => u.pathname === "/v1/groups:lookup").map((u) => u.searchParams.get("groupKey.id")).sort();
  assert.deepEqual(asked, ["deleted@co.com", "kuriko-builders@co.com"]);
});

test("no policy groups means no calls", async () => {
  const { lookup, calls } = workspace({});
  assert.deepEqual(await lookup("dan@co.com", []), []);
  assert.equal(calls.length, 0);
});

test("refuses emails that could change a query", async () => {
  const { lookup, calls } = workspace({ "g@co.com": [[]] });
  for (const bad of ["x' || true || 'y@co.com", "a b@co.com", "nobody"]) await assert.rejects(lookup(bad, ["g@co.com"]));
  assert.equal(calls.length, 0);
});

test("a failed lookup fails, rather than returning no groups", async () => {
  const lookup = googleWorkspaceGroups({ getToken: async () => "t", fetch: (async () => reply({ error: { message: "denied" } }, 403)) as typeof fetch });
  await assert.rejects(lookup("dan@co.com", ["g@co.com"]), /403/);
});

test("a team's members: every page, nested groups' people included, by lower-case email", async () => {
  const { members } = workspace({ "design@co.com": [[member("Ana@co.com"), member("design-leads@co.com")], [member("ben@co.com"), member("not an email")]] });
  assert.deepEqual(await members("Design@co.com"), ["ana@co.com", "ben@co.com", "design-leads@co.com"]);
});

test("a team Workspace doesn't have, or that isn't a group's email, has no members to find", async () => {
  const { members, calls } = workspace({});
  assert.equal(await members("typo@co.com"), null);
  assert.equal(await members("sales-team"), null);
  assert.equal(calls.length, 1); // only the lookup that found nothing
});

test("the Workspace's groups: its customer from a group Kuriko knows, then every page of the listing", async () => {
  const calls: string[] = [];
  const fakeFetch = (async (u: URL) => {
    calls.push(u.pathname + u.search);
    if (u.pathname === "/v1/groups:lookup")
      return u.searchParams.get("groupKey.id") === "kuriko-builders@co.com" ? reply({ name: "groups/b1" }) : reply({}, 404);
    if (u.pathname === "/v1/groups/b1") return reply({ name: "groups/b1", parent: "customers/C0abc" });
    if (u.pathname === "/v1/groups" && u.searchParams.get("parent") === "customers/C0abc")
      return u.searchParams.get("pageToken")
        ? reply({ groups: [{ groupKey: { id: "Design@co.com" }, displayName: "Design" }] })
        : reply({ groups: [{ groupKey: { id: "sales@co.com" }, displayName: "Sales" }], nextPageToken: "2" });
    return reply({}, 403);
  }) as typeof globalThis.fetch;
  const list = googleDirectoryGroups({ getToken: async () => "t", fetch: fakeFetch });
  assert.deepEqual(await list(["gone@co.com", "kuriko-builders@co.com"]), [{ email: "design@co.com", name: "Design" }, { email: "sales@co.com", name: "Sales" }]);
  // The customer is remembered: the next listing goes straight to it.
  calls.length = 0;
  await list(["kuriko-builders@co.com"]);
  assert.ok(calls.every((c) => c.startsWith("/v1/groups?")));
});

test("no groups to start from, or not allowed to list them: null, and people type a team instead", async () => {
  const denied = (async (u: URL) =>
    u.pathname === "/v1/groups:lookup" ? reply({ name: "groups/b1" }) : u.pathname === "/v1/groups/b1" ? reply({ parent: "customers/C0abc" }) : reply({ error: {} }, 403)) as typeof globalThis.fetch;
  assert.equal(await googleDirectoryGroups({ getToken: async () => "t", fetch: denied })(["kuriko-builders@co.com"]), null);
  assert.equal(await googleDirectoryGroups({ getToken: async () => "t", fetch: denied })(["not-a-group"]), null);
});

test("someone is in a group when any of their keys is their email (a member can carry several)", async () => {
  const several = { preferredMemberKey: [{ id: "dan.alias@co.com" }, { id: "dan@co.com" }] };
  const { lookup } = workspace({ "sales@co.com": [[several]], "eng@co.com": [[{ preferredMemberKey: [{ id: "dan.alias@co.com" }] }]] });
  assert.deepEqual(await lookup("dan@co.com", ["sales@co.com", "eng@co.com"]), ["sales@co.com"]);
});
