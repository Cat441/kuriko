import { test } from "node:test";
import assert from "node:assert/strict";
import { EVERYONE, MASK, applyMasking, authorize, canBuild, canBuildTool, canEdit, canManage, canSee, canView, manifestViolations, resolvePrincipal, sameNeeds, toolRole, withTeams, type ToolAccess } from "./policy.ts";
import type { AccessGroup, RoleRule } from "./types.ts";

const groups: AccessGroup[] = [
  {
    id: "sales",
    name: "data:sales:write",
    idpGroups: ["sales-team"],
    grants: [
      { connector: "hubspot", resources: ["deals"], access: "write" },
      { connector: "warehouse", resources: ["sales"], access: "read", mask: ["email", "phone"] },
    ],
  },
  {
    id: "marketing",
    name: "data:marketing:read",
    idpGroups: ["marketing-team", "6f1c2a90-entra-object-id"],
    grants: [{ connector: "warehouse", resources: ["sales"], access: "read", mask: ["phone"] }],
  },
];

const roleRules: RoleRule[] = [
  { idpGroup: "kuriko-builders", role: "Builder" },
  { idpGroup: "kuriko-admins", role: "Admin" },
];

const who = (idpGroups: string[]) =>
  resolvePrincipal({ email: "a@co", name: "A", idpGroups }, { groups, roleRules });

test("role is the highest matching rule, and Viewer by default", () => {
  assert.equal(who([]).role, "Viewer");
  assert.equal(who(["kuriko-builders"]).role, "Builder");
  assert.equal(who(["kuriko-builders", "kuriko-admins"]).role, "Admin");
});

test("only builders and admins may build", () => {
  assert.equal(canBuild(who([])), false, "a Viewer");
  assert.equal(canBuild(who(["kuriko-builders"])), true);
  assert.equal(canBuild(who(["kuriko-admins"])), true);
  assert.equal(canBuild(who(["sales-team", "marketing-team"])), false, "data groups confer no role");
});

test("an access group can be conferred by any of its IdP identifiers", () => {
  assert.deepEqual(who(["6f1c2a90-entra-object-id"]).groups.map((g) => g.id), ["marketing"]);
});

test("unknown IdP groups grant nothing", () => {
  assert.deepEqual(who(["not-a-group"]).groups, []);
  assert.equal(authorize(who(["not-a-group"]), { connector: "hubspot", resource: "deals", access: "read" }).allowed, false);
});

test("write covers read, read does not cover write", () => {
  const p = who(["sales-team"]);
  assert.equal(authorize(p, { connector: "hubspot", resource: "deals", access: "read" }).allowed, true);
  assert.equal(authorize(p, { connector: "warehouse", resource: "sales", access: "write" }).allowed, false);
});

test("a builder can't deploy a tool that declares data they lack", () => {
  const v = manifestViolations(who(["sales-team"]), [
    { connector: "hubspot", resource: "deals", access: "write" },
    { connector: "stripe", resource: "charges", access: "read" },
  ]);
  assert.deepEqual(v.map((x) => x.need.connector), ["stripe"]);
});

test("a tool is hidden unless the viewer can read all of its needs", () => {
  const needs = [{ connector: "hubspot", resource: "deals", access: "write" as const }];
  assert.equal(canView(who(["sales-team"]), needs), true);
  assert.equal(canView(who(["marketing-team"]), needs), false);
});

test("sharing: a tool's owner and admins, then the best of everyone, the person and their teams", () => {
  const tool = (t: Partial<ToolAccess> = {}): ToolAccess => ({ ownerEmail: "owner@co", visibility: "private", needs: [], ...t });
  const as = (email: string, idpGroups: string[] = []) => resolvePrincipal({ email, name: email, idpGroups }, { groups, roleRules });
  assert.equal(toolRole(as("owner@co"), tool()), "owner");
  assert.equal(toolRole(as("x@co", ["kuriko-admins"]), tool()), "owner");
  assert.equal(toolRole(as("a@co"), tool()), null); // private: nobody else

  const shared = tool({ shares: [{ kind: "person", who: "A@co", role: "viewer" }, { kind: "team", who: "sales-team", role: "editor" }] });
  assert.equal(toolRole(as("a@co"), shared), "viewer"); // emails match whatever their case
  assert.equal(toolRole(as("a@co", ["sales-team"]), shared), "editor"); // the better of the two
  assert.equal(toolRole(as("b@co", ["marketing-team"]), shared), null);
  // A team is the identity provider's group as it sends it, whether or not policy.yaml names it.
  assert.equal(toolRole(as("c@co", ["design-team"]), tool({ shares: [{ kind: "team", who: "design-team", role: "viewer" }] })), "viewer");

  // Everyone, as editors unless the owner says viewers.
  assert.equal(toolRole(as("b@co"), tool({ visibility: "org" })), "viewer", "viewers unless it says editors");
  assert.equal(toolRole(as("b@co"), tool({ visibility: "org", everyoneRole: "editor" })), "editor");
  const everyoneViews = tool({ visibility: "org", everyoneRole: "viewer", shares: [{ kind: "team", who: "sales-team", role: "editor" }] });
  assert.deepEqual([canSee(as("b@co"), everyoneViews), canEdit(as("b@co"), everyoneViews)], [true, false]);
  assert.equal(canEdit(as("d@co", ["sales-team"]), everyoneViews), true);
});

test("builders: editors who may change the tool itself, if policy.yaml lets them build at all", () => {
  const as = (email: string, idpGroups: string[] = []) => resolvePrincipal({ email, name: email, idpGroups }, { groups, roleRules });
  const t: ToolAccess = {
    ownerEmail: "owner@co",
    visibility: "org",
    everyoneRole: "editor",
    needs: [],
    shares: [{ kind: "person", who: "a@co", role: "builder" }, { kind: "team", who: "sales-team", role: "viewer" }],
  };
  // The best of everything it's shared as: builder beats editor and viewer.
  assert.equal(toolRole(as("a@co", ["sales-team"]), t), "builder");
  assert.equal(canEdit(as("a@co"), t), true);
  // Changing the tool needs the Builder role too; sharing alone doesn't make someone a builder.
  assert.equal(canBuildTool(as("a@co", ["kuriko-builders"]), t), true);
  assert.equal(canBuildTool(as("a@co"), t), false);
  assert.equal(canBuildTool(as("b@co", ["kuriko-builders"]), t), false, "everyone are editors here, not builders");
  // Owners and admins can, Builder role or not.
  assert.equal(canBuildTool(as("owner@co"), t), true);
  assert.equal(canBuildTool(as("x@co", ["kuriko-admins"]), t), true);
  // Sharing, data needs, archiving: still only its owner and admins.
  assert.equal(canManage(as("a@co", ["kuriko-builders"]), t), false);
  // Their data grants are still the ceiling, and an archived tool is closed to them as to everyone.
  const needsDeals: ToolAccess = { ...t, needs: [{ connector: "hubspot", resource: "deals", access: "write" }] };
  assert.equal(canBuildTool(as("a@co", ["kuriko-builders"]), needsDeals), false);
  assert.equal(canBuildTool(as("a@co", ["kuriko-builders", "sales-team"]), needsDeals), true);
  assert.equal(canBuildTool(as("a@co", ["kuriko-builders"]), { ...t, status: "archived" }), false);
});

test("the same needs in any order, listed once or twice, are the same needs", () => {
  const deals = { connector: "hubspot", resource: "deals", access: "write" as const };
  const sales = { connector: "warehouse", resource: "sales", access: "read" as const };
  assert.equal(sameNeeds([deals, sales], [sales, deals, sales]), true);
  assert.equal(sameNeeds([deals], [{ ...deals, access: "read" }]), false);
  assert.equal(sameNeeds([deals], [deals, sales]), false);
  assert.equal(sameNeeds([], []), true);
});

test("an archived tool is closed to everyone, its owner and admins included, however it's shared", () => {
  const as = (email: string, idpGroups: string[] = []) => resolvePrincipal({ email, name: email, idpGroups }, { groups, roleRules });
  const t: ToolAccess = { ownerEmail: "owner@co", visibility: "org", needs: [], shares: [{ kind: "person", who: "a@co", role: "editor" }], status: "archived" };
  for (const p of [as("owner@co"), as("x@co", ["kuriko-admins"]), as("a@co"), as("b@co")]) {
    assert.equal(toolRole(p, t), null, p.email);
    assert.equal(canEdit(p, t), false, p.email);
  }
  assert.equal(toolRole(as("owner@co"), { ...t, status: "active" }), "owner");
});

test("teams Kuriko checks against the directory follow its answer, not the last sign-in", () => {
  const t: ToolAccess = { ownerEmail: "owner@co", visibility: "private", needs: [], shares: [{ kind: "team", who: "design@co", role: "editor" }, { kind: "team", who: "sales-team", role: "viewer" }] };
  const p = resolvePrincipal({ email: "a@co", name: "A", idpGroups: ["sales-team"] }, { groups, roleRules });
  // Joined design@co since signing in (sign-in never reported it: policy.yaml doesn't name it).
  assert.equal(toolRole(withTeams(p, { checked: new Set(["design@co"]), memberOf: ["design@co"] }), t), "editor");
  // Left sales-team since signing in: the directory's answer wins over the sign-in's.
  assert.equal(toolRole(withTeams(p, { checked: new Set(["sales-team"]), memberOf: [] }), t), null);
  // A team never checked: as sign-in reported it.
  assert.equal(toolRole(withTeams(p, { checked: new Set(), memberOf: [] }), t), "viewer");
  // Data grants still come from sign-in groups, whatever the directory says about teams.
  assert.equal(withTeams(p, { checked: new Set(["sales-team"]), memberOf: [] }).groups.length, p.groups.length);
});

test("sharing never reaches past someone's data grants", () => {
  const needs = [{ connector: "hubspot", resource: "deals", access: "read" as const }];
  const t: ToolAccess = { ownerEmail: "owner@co", visibility: "org", needs, shares: [{ kind: "person", who: "m@co", role: "editor" }] };
  const marketing = resolvePrincipal({ email: "m@co", name: "M", idpGroups: ["marketing-team"] }, { groups, roleRules });
  assert.equal(toolRole(marketing, t), null);
  // Not even its owner's, if their grants are gone.
  assert.equal(toolRole(resolvePrincipal({ email: "owner@co", name: "O", idpGroups: [] }, { groups, roleRules }), t), null);
});

test("a field is masked only when every granting group masks it", () => {
  const rows = [{ name: "Ada", email: "ada@x", phone: "123" }];
  const salesOnly = applyMasking(who(["sales-team"]), "warehouse", "sales", rows);
  assert.ok(salesOnly.ok);
  assert.deepEqual(salesOnly.rows, [{ name: "Ada", email: MASK, phone: MASK }]);

  const both = applyMasking(who(["sales-team", "marketing-team"]), "warehouse", "sales", rows);
  assert.ok(both.ok);
  assert.deepEqual(both.rows, [{ name: "Ada", email: "ada@x", phone: MASK }]);
});

test("a mask hides a field whatever case the source gives its name", () => {
  // BigQuery keeps column names as created (SSN); Snowflake's quoted names keep theirs (Email).
  const r = applyMasking(who(["sales-team"]), "warehouse", "sales", [{ Name: "Ada", EMAIL: "ada@x", Phone: "123" }]);
  assert.ok(r.ok);
  assert.deepEqual(r.rows, [{ Name: "Ada", EMAIL: MASK, Phone: MASK }]);
  assert.deepEqual(r.masked, ["EMAIL", "Phone"]);
});

test("a dotted mask reaches into nested values and lists of them, as row rules do", () => {
  const nested: AccessGroup = {
    id: "eng",
    name: "eng",
    idpGroups: ["eng"],
    grants: [{ connector: "github", resources: ["commits"], access: "read", mask: ["author.email", "reviewers.email", "secret"] }],
  };
  const p = resolvePrincipal({ email: "a@co", name: "A", idpGroups: ["eng"] }, { groups: [nested], roleRules });
  const rows = [
    {
      sha: "abc",
      author: { login: "ada", email: "ada@x" },
      reviewers: [{ login: "bo", email: "bo@x" }, { login: "cy", email: "cy@x" }],
      secret: { token: "t", nested: { more: "m" } },
    },
  ];
  const r = applyMasking(p, "github", "commits", rows);
  assert.ok(r.ok);
  assert.deepEqual(r.rows, [
    {
      sha: "abc",
      author: { login: "ada", email: MASK },
      reviewers: [{ login: "bo", email: MASK }, { login: "cy", email: MASK }],
      secret: MASK, // a masked parent hides everything under it
    },
  ]);
  assert.deepEqual(r.masked, ["author.email", "reviewers.email", "secret"]);
  // Values that aren't plain objects (a driver's Date or bytes) pass through untouched.
  const when = new Date(0);
  const bytes = new Uint8Array([1, 2, 3]);
  const plain = applyMasking(p, "github", "commits", [{ sha: "x", at: when, raw: bytes, author: null, reviewers: [], secret: null }]);
  assert.ok(plain.ok);
  assert.equal(plain.rows[0]!.at, when);
  assert.equal(plain.rows[0]!.raw, bytes);
  // The caller's rows are left as they were.
  assert.equal(rows[0]!.author.email, "ada@x");
});

test("a field stays hidden when one group masks it and another masks its parent", () => {
  // eng hides author.email; audit hides all of author. Neither lets anyone see the email.
  const grant = (id: string, mask: string[]): AccessGroup => ({ id, name: id, idpGroups: [id], grants: [{ connector: "github", resources: ["commits"], access: "read", mask }] });
  const p = resolvePrincipal({ email: "a@co", name: "A", idpGroups: ["eng", "audit"] }, { groups: [grant("eng", ["author.email"]), grant("audit", ["Author"])], roleRules });
  const r = applyMasking(p, "github", "commits", [{ sha: "abc", author: { login: "ada", email: "ada@x" }, tags: [{ author: { email: "t@x" } }] }]);
  assert.ok(r.ok);
  assert.deepEqual(r.rows, [{ sha: "abc", author: { login: "ada", email: MASK }, tags: [{ author: { email: "t@x" } }] }]);
  assert.deepEqual(r.masked, ["author.email"]);
});

test("a row that isn't a plain object is still masked, never passed through whole", () => {
  class DriverRow {
    name: string;
    email: string;
    phone: string;
    constructor(name: string, email: string, phone: string) {
      this.name = name;
      this.email = email;
      this.phone = phone;
    }
  }
  const r = applyMasking(who(["sales-team"]), "warehouse", "sales", [new DriverRow("Ada", "ada@x", "1") as never]);
  assert.ok(r.ok);
  assert.deepEqual(r.rows, [{ name: "Ada", email: MASK, phone: MASK }]);
});

test("a mask that names no field refuses the read instead of hiding nothing", () => {
  const typo = (mask: string[]) =>
    resolvePrincipal({ email: "a@co", name: "A", idpGroups: ["g"] }, { groups: [{ id: "g", name: "g", idpGroups: ["g"], grants: [{ connector: "crm", resources: ["contacts"], access: "read", mask }] }], roleRules });
  const rows = [{ name: "Ada", email: "ada@x", author: { login: "ada", email: "a@x" }, tags: [{ label: "vip" }] }];

  const r = applyMasking(typo(["emial"]), "crm", "contacts", rows);
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.reason : "", /masks "emial" on crm\/contacts, but it has no such field.*policy\.yaml/);
  // Nested: the parent is there, the field under it isn't.
  const nested = applyMasking(typo(["author.emial"]), "crm", "contacts", rows);
  assert.match(!nested.ok ? nested.reason : "", /"author\.emial"/);
  // Into lists of records, as masking does.
  assert.equal(applyMasking(typo(["tags.label"]), "crm", "contacts", rows).ok, true);
  assert.equal(applyMasking(typo(["tags.lable"]), "crm", "contacts", rows).ok, false);
  // Any case matches, as masking does; and a field that's there but empty (null) still counts.
  assert.equal(applyMasking(typo(["EMAIL"]), "crm", "contacts", rows).ok, true);
  assert.equal(applyMasking(typo(["phone"]), "crm", "contacts", [{ name: "Ada", phone: null }]).ok, true);
  // Nothing to judge by, and nothing that could show: no rows, or a parent that's null in every row.
  assert.equal(applyMasking(typo(["emial"]), "crm", "contacts", []).ok, true);
  assert.equal(applyMasking(typo(["author.emial"]), "crm", "contacts", [{ name: "Ada", author: null }]).ok, true);
  // A field found in any row is enough (sources may leave a field out of some rows).
  assert.equal(applyMasking(typo(["phone"]), "crm", "contacts", [{ name: "Ada" }, { name: "Bo", phone: "1" }]).ok, true);
});

test("masking refuses rows the caller can't read", () => {
  assert.equal(applyMasking(who([]), "warehouse", "sales", [{ a: 1 }]).ok, false);
});

test("an access group linked to EVERYONE covers anyone who signs in, but never confers a role", () => {
  const all: AccessGroup = { id: "all", name: "everyone", idpGroups: [EVERYONE], grants: [{ connector: "crm", resources: ["interviews"], access: "write" }] };
  const p = resolvePrincipal({ email: "new@co", name: "New", idpGroups: [] }, { groups: [...groups, all], roleRules: [...roleRules, { idpGroup: EVERYONE, role: "Admin" }] });
  assert.deepEqual(p.groups.map((g) => g.id), ["all"]);
  assert.equal(authorize(p, { connector: "crm", resource: "interviews", access: "write" }).allowed, true);
  assert.equal(p.role, "Viewer");
  // An IdP can't send "*" to become everyone else either: it matches as itself, not as a wildcard.
  assert.deepEqual(who(["*"]).groups, []);
});

test("a row that isn't a record refuses the read and says which source sent it, never passes it through", () => {
  const p = who(["sales-team"]);
  for (const rows of [[null], [{ name: "Ada", email: "a@x", phone: "1" }, null], ["x"], [7], [["Ada", "a@x"]]] as unknown[][]) {
    const r = applyMasking(p, "warehouse", "sales", rows as never);
    assert.equal(r.ok, false, JSON.stringify(rows));
    assert.equal(!r.ok && "sourceError" in r && r.sourceError, true, JSON.stringify(rows));
    assert.match(!r.ok ? r.reason : "", /^warehouse\/sales sent a row that isn't a record \((null|text|a number|a list)\), so Kuriko can't apply policy to it: nothing was shown\./);
  }
  // Records of any kind a driver makes (classes included) are still masked as before.
  assert.equal(applyMasking(p, "warehouse", "sales", [{ name: "Ada", email: "a@x", phone: "1" }]).ok, true);
});

test("a row that isn't a record is refused, even one that is undefined", () => {
  for (const row of [undefined, null, "text", 3, [1]]) {
    const r = applyMasking(who(["sales-team"]), "warehouse", "sales", [{ email: "a", phone: "b" }, row] as never);
    assert.equal(r.ok, false, String(row));
    assert.ok("sourceError" in r && r.sourceError, String(row));
  }
});
