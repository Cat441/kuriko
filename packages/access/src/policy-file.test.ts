import { test } from "node:test";
import assert from "node:assert/strict";
import { PolicyFileError, describeChange, diffPolicy, fileConnector, normalize, parsePolicy, policyToFile, secretLabel, secretRefIn, secretsSetting, type PolicyState } from "./policy-file.ts";

const ref = (name: string) => `projects/p/secrets/${name}`;

const file = {
  roles: { "Kuriko-Admins@Example.com": "Admin", "kuriko-builders@example.com": "Builder" },
  connectors: {
    crm: { name: "CRM (company)", kind: "api", base_url: "https://api.crm.example", secret: "kuriko-connector-crm", resources: { interviews: { path: "/interviews", add: { path: "/interviews" } } } },
    warehouse: { name: "Warehouse", kind: "postgres", secret: "kuriko-connector-warehouse" },
  },
  access: [
    { group: "Everyone", connector: "crm", resources: ["interviews"], access: "write" },
    { group: "sales@example.com", connector: "warehouse", resources: ["deals", "accounts"], access: "read", mask: ["email"] },
  ],
};

test("a policy file becomes the normalized state: secrets resolved, groups as the IdP sends them, everything sorted", () => {
  const s = parsePolicy(file, ref);
  assert.deepEqual(s.roles, [
    { group: "kuriko-admins@example.com", role: "Admin" },
    { group: "kuriko-builders@example.com", role: "Builder" },
  ]);
  assert.deepEqual(s.connectors.map((c) => [c.id, c.secretRef, c.config]), [
    ["crm", "projects/p/secrets/kuriko-connector-crm", { base_url: "https://api.crm.example", resources: { interviews: { path: "/interviews", add: { path: "/interviews" } } } }],
    ["warehouse", "projects/p/secrets/kuriko-connector-warehouse", { schema: "public" }],
  ]);
  assert.deepEqual(s.grants, [
    { group: "*", connector: "crm", resources: ["interviews"], access: "write", mask: [] },
    { group: "sales@example.com", connector: "warehouse", resources: ["accounts", "deals"], access: "read", mask: ["email"] },
  ]);
});

test("an empty file is a valid, empty policy", () => {
  assert.deepEqual(parsePolicy(null, ref), { roles: [], connectors: [], grants: [], clients: ["claude", "claude-code"], reviews: "org-wide", analytics: "people", usageReport: "on", maxRecordsPerDay: 1000 });
});

test("every problem is reported at once, in words an admin can act on", () => {
  const bad = {
    rolez: {},
    roles: { everyone: "Admin", "x@y.z": "Owner" },
    connectors: { crm: { name: "CRM", kind: "api", base_url: "https://api.crm.example", secret: "ntn_actualtoken123", resources: { interviews: "/interviews" } } },
    access: [
      { group: "everyone", connector: "hubspot", resources: ["deals"], access: "read" },
      { group: "everyone", connector: "crm", resources: ["meetings"], access: "admin" },
    ],
  };
  assert.throws(() => parsePolicy(bad, ref), (e: PolicyFileError) => {
    const all = e.problems.join("\n");
    for (const want of ['Unknown section "rolez"', "everyone can't be given a role", "should be Admin, Builder or Viewer", "looks like a credential itself", 'no connector "hubspot"', 'no resource "meetings"', "read or write"])
      assert.ok(all.includes(want), `missing: ${want}\n${all}`);
    return true;
  });
});

test("one grant per group, connector and level", () => {
  const twice = { ...file, access: [file.access[0], { ...file.access[0] }] };
  assert.throws(() => parsePolicy(twice, ref), /already has write on crm/);
});

test("a plan lists adds, changes and removals, and nothing when they match", () => {
  const want = parsePolicy(file, ref);
  assert.deepEqual(diffPolicy(want, want), []);
  const have: PolicyState = {
    reviews: "org-wide",
    analytics: "people",
    usageReport: "on",
    maxRecordsPerDay: 1000,
    roles: [{ group: "kuriko-admins@example.com", role: "Builder" }, { group: "old@example.com", role: "Admin" }],
    connectors: [{ ...want.connectors[0]!, config: { base_url: "https://api.crm.example", resources: {} } }],
    grants: [{ group: "*", connector: "crm", resources: ["interviews"], access: "read", mask: [] }],
    clients: want.clients,
  };
  const lines = diffPolicy(have, want).map((c) => `${c.op} ${describeChange(c)}`);
  assert.deepEqual(lines, [
    "change kuriko-admins@example.com: Builder → Admin",
    "add kuriko-builders@example.com becomes Builder",
    "remove old@example.com is no longer Admin",
    "change data source crm: CRM (company): resources.interviews.add.path (none) → /interviews; resources.interviews.path (none) → /interviews",
    "add data source warehouse: Warehouse (postgres, secret kuriko-connector-warehouse)",
    "add everyone: write on crm: interviews",
    "add sales@example.com: read on warehouse: accounts, deals (masked: email)",
    "remove everyone: read on crm: interviews",
  ]);
});

test("secrets: any name in this project or another; never a credential, never one of Kuriko's own", () => {
  const withSecret = (secret: string) => ({ connectors: { wh: { name: "Warehouse", kind: "postgres", secret } } });
  assert.equal(parsePolicy(withSecret("warehouse_readonly"), ref).connectors[0]!.secretRef, "projects/p/secrets/warehouse_readonly");
  assert.equal(parsePolicy(withSecret("projects/acme-secrets/secrets/wh-ro"), (x) => x).connectors[0]!.secretRef, "projects/acme-secrets/secrets/wh-ro");
  assert.ok(parsePolicy(withSecret("kuriko-connector-wh"), ref));
  for (const own of ["kuriko-database-url", "kuriko-auth-secret", "kuriko-idp-client-secret", "projects/x-12345/secrets/kuriko-release-token"])
    assert.throws(() => parsePolicy(withSecret(own), ref), /Kuriko's own secrets/, own);
  for (const token of ["ntn_4a1b2c3d4e5f", "sk-ant-api03-abc", "AKIAIOSFODNN7EXAMPLE", "Zx9vQ2mLp4Rt8sWk1yBn6cHd3fGj7aKe"])
    assert.throws(() => parsePolicy(withSecret(token), ref), /looks like a credential/, token);
  assert.throws(() => parsePolicy(withSecret("has spaces"), ref), /should name the secret/);
});

test("on Azure, a secret's name alone means Kuriko's own vault; another vault's secret is named by its address", () => {
  const vault = "https://acme-kv.vault.azure.net";
  const withSecret = (secret: string) => ({ connectors: { wh: { name: "Warehouse", kind: "postgres", secret } } });
  const refOf = (secret: string) => parsePolicy(withSecret(secret), secretRefIn(vault)).connectors[0]!.secretRef;
  assert.equal(refOf("warehouse-readonly"), `${vault}/secrets/warehouse-readonly`);
  assert.equal(secretRefIn(`${vault}/`)("crm"), `${vault}/secrets/crm`);
  assert.equal(refOf("https://data-kv.vault.azure.net/secrets/wh-ro"), "https://data-kv.vault.azure.net/secrets/wh-ro");
  assert.throws(() => parsePolicy(withSecret("https://acme-kv.vault.azure.net/secrets/kuriko-database-url"), secretRefIn(vault)), /Kuriko's own secrets/);
  for (const bad of ["https://evil.example.com/secrets/x", "https://acme-kv.vault.azure.net/secrets/x/123abc", "http://acme-kv.vault.azure.net/secrets/x"])
    assert.throws(() => parsePolicy(withSecret(bad), secretRefIn(vault)), /should name the secret/, bad);
  // Google Cloud's form is unchanged.
  assert.equal(secretRefIn("acme-1")("crm"), "projects/acme-1/secrets/crm");
});

test("on AWS, a secret's name alone means the install's own account and region; one elsewhere is named by its ARN", () => {
  const home = "arn:aws:secretsmanager:eu-west-2:111122223333:secret:";
  const withSecret = (secret: string) => ({ connectors: { wh: { name: "Warehouse", kind: "postgres", secret } } });
  const refOf = (secret: string) => parsePolicy(withSecret(secret), secretRefIn(home)).connectors[0]!.secretRef;
  assert.equal(refOf("warehouse-readonly"), `${home}warehouse-readonly`);
  const elsewhere = "arn:aws:secretsmanager:us-east-1:444455556666:secret:data/warehouse-AbCdEf";
  assert.equal(refOf(elsewhere), elsewhere);
  for (const own of [`${home}kuriko-database-url`, `${home}kuriko-database-url-AbCdEf`, `${home}team/kuriko-auth-secret`])
    assert.throws(() => parsePolicy(withSecret(own), secretRefIn(home)), /Kuriko's own secrets/, own);
  assert.throws(() => parsePolicy(withSecret(`${home}Zx9vQ2mLp4Rt8sWk1yBn6cHd3fGj7aKe`), secretRefIn(home)), /looks like a credential/);
  for (const bad of ["arn:aws:secretsmanager:eu-west-2:1111:secret:x", "arn:aws:s3:::bucket/secret", "arn:aws:secretsmanager:eu-west-2:111122223333:secret:has spaces"])
    assert.throws(() => parsePolicy(withSecret(bad), secretRefIn(home)), /should name the secret/, bad);
  assert.equal(secretsSetting([`${home}crm`, elsewhere, `${home}crm`], home), `data_source_secrets = ["crm", "${elsewhere}"]`);
  assert.equal(secretLabel(`${home}crm`, home), "crm");
  assert.equal(secretLabel(elsewhere, home), elsewhere);
});

test("the module setting to add, and a secret's label, in each cloud's form", () => {
  const vault = "https://acme-kv.vault.azure.net";
  assert.equal(
    secretsSetting([`${vault}/secrets/crm`, "https://data-kv.vault.azure.net/secrets/wh", `${vault}/secrets/crm`], vault),
    'data_source_secrets = [{ name = "crm" }, { name = "wh", key_vault_id = "<https://data-kv.vault.azure.net\'s resource id>" }]',
  );
  assert.equal(secretsSetting(["projects/acme-1/secrets/crm", "projects/data/secrets/wh"], "acme-1"), 'data_source_secrets = ["crm", "projects/data/secrets/wh"]');
  assert.equal(secretLabel(`${vault}/secrets/crm`, vault), "crm");
  assert.equal(secretLabel("https://data-kv.vault.azure.net/secrets/wh", vault), "https://data-kv.vault.azure.net/secrets/wh");
  assert.equal(secretLabel("projects/acme-1/secrets/crm", "acme-1"), "crm");
});

test("'*' grants every table of a database, and only where tables are named", () => {
  const pg = (access: unknown[]) => ({ connectors: { wh: { name: "Warehouse", kind: "postgres", secret: "wh-ro" } }, access });
  assert.deepEqual(parsePolicy(pg([{ group: "data@acme.com", connector: "wh", resources: ["*"], access: "read" }]), ref).grants[0]!.resources, ["*"]);
  assert.throws(() => parsePolicy(pg([{ group: "everyone", connector: "wh", resources: ["*"], access: "write" }]), ref), /read-only/);
  assert.throws(() => parsePolicy(pg([{ group: "everyone", connector: "wh", resources: ["x; drop"], access: "read" }]), ref), /isn't a table name/);
  assert.throws(() => parsePolicy({ ...file, access: [{ group: "everyone", connector: "crm", resources: ["*"], access: "read" }] }, ref), /no resource "\*"/);
});

test("per-person: an OAuth client, whose secret is named, never pasted", () => {
  const oauth = { authorize_url: "https://crm.example/oauth/authorize", token_url: "https://api.crm.example/oauth/token", client_id: "1a2b3c4d-5e6f" };
  const n = (c: Record<string, unknown>) => ({ connectors: { np: { name: "CRM", kind: "api", base_url: "https://api.crm.example", credentials: "per-person", resources: { notes: "/notes" }, ...c } } });
  const s = parsePolicy(n({ oauth, secret: "crm-oauth-client" }), ref);
  assert.equal(s.connectors[0]!.mode, "delegated");
  assert.deepEqual(s.connectors[0]!.config, { base_url: "https://api.crm.example", resources: { notes: { path: "/notes" } }, oauth });
  assert.throws(() => parsePolicy(n({ secret: "crm-oauth-client" }), ref), /needs oauth/);
  assert.throws(() => parsePolicy(n({ oauth, secret: "ntn_actualtoken123" }), ref), /looks like a credential itself/);
  assert.throws(() => parsePolicy({ connectors: { pg: { name: "PG", kind: "postgres", credentials: "per-person", secret: "pg" } } }, ref), /only api sources can be per-person/);
});

test("the same policy compares equal whatever order its fields arrive in (file vs database rows)", () => {
  const fromFile = parsePolicy(file, ref);
  // As the database returns them: columns in another order, config keys in another order.
  const fromDb: PolicyState = {
    reviews: fromFile.reviews,
    analytics: fromFile.analytics,
    usageReport: fromFile.usageReport,
    maxRecordsPerDay: fromFile.maxRecordsPerDay,
    roles: fromFile.roles.map((r) => ({ role: r.role, group: r.group })),
    connectors: fromFile.connectors.map((c) => ({ mode: c.mode, secretRef: c.secretRef, config: Object.fromEntries(Object.entries(c.config).reverse()), id: c.id, kind: c.kind, name: c.name })),
    grants: fromFile.grants.map((g) => ({ mask: g.mask, access: g.access, resources: [...g.resources].reverse(), connector: g.connector, group: g.group })),
    clients: [...fromFile.clients].reverse(),
  };
  assert.deepEqual(diffPolicy(fromDb, fromFile), []);
  assert.equal(JSON.stringify(normalize(fromDb)), JSON.stringify(normalize(fromFile)));
});

test("BigQuery: a dataset, no secret, read only, read with Kuriko's own identity; '*' means every table", () => {
  const bq = (c: Record<string, unknown>, access: unknown[] = []) => ({ connectors: { wh: { name: "Warehouse", kind: "bigquery", ...c } }, access });
  const s = parsePolicy(bq({ dataset: "acme-data.analytics" }, [{ group: "data@acme.com", connector: "wh", resources: ["*"], access: "read", rows: { region: "emea" } }]), ref);
  assert.deepEqual(s.connectors[0], { id: "wh", name: "Warehouse", kind: "bigquery", mode: "identity", secretRef: null, config: { dataset: "analytics", project: "acme-data" } });
  assert.deepEqual(parsePolicy(bq({ dataset: "analytics", project: "acme-data" }), ref).connectors[0]!.config, { dataset: "analytics", project: "acme-data" });
  assert.deepEqual(parsePolicy(bq({ dataset: "analytics" }), ref).connectors[0]!.config, { dataset: "analytics" });
  assert.throws(() => parsePolicy(bq({ dataset: "analytics", secret: "x" }), ref), /BigQuery needs no secret/);
  assert.throws(() => parsePolicy(bq({ dataset: "acme-data.analytics", project: "other-proj" }), ref), /keep one/);
  assert.throws(() => parsePolicy(bq({ dataset: "a b" }), ref), /dataset should be/);
  assert.throws(() => parsePolicy(bq({ dataset: "analytics", credentials: "per-person" }), ref), /only api sources can be per-person/);
  assert.throws(() => parsePolicy(bq({ dataset: "analytics" }, [{ group: "everyone", connector: "wh", resources: ["*"], access: "write" }]), ref), /read-only/);
  assert.throws(() => parsePolicy(bq({ dataset: "analytics" }, [{ group: "everyone", connector: "wh", resources: ["x; drop"], access: "read" }]), ref), /isn't a table name/);
  assert.match(describeChange(diffPolicy(parsePolicy({}, ref), s).find((c) => c.kind === "connector")!), /dataset acme-data\.analytics, read with Kuriko's own identity/);
});

test("Snowflake: a key in Secret Manager plus where to sign in and read; schema defaults to PUBLIC", () => {
  const sf = (c: Record<string, unknown>, access: unknown[] = []) => ({
    connectors: { sf: { name: "Snowflake", kind: "snowflake", secret: "snowflake-reader-key", account: "acme-analytics", user: "KURIKO_READER", warehouse: "COMPUTE_WH", database: "ANALYTICS", ...c } },
    access,
  });
  const s = parsePolicy(sf({ role: "KURIKO_READ" }, [{ group: "data@acme.com", connector: "sf", resources: ["orders"], access: "read", rows: { rep_email: "$me" } }]), ref);
  assert.deepEqual(s.connectors[0], {
    id: "sf", name: "Snowflake", kind: "snowflake", mode: "service", secretRef: "projects/p/secrets/snowflake-reader-key",
    config: { account: "acme-analytics", database: "ANALYTICS", role: "KURIKO_READ", schema: "PUBLIC", user: "KURIKO_READER", warehouse: "COMPUTE_WH" },
  });
  assert.throws(() => parsePolicy(sf({ secret: undefined }), ref), /private key/);
  assert.throws(() => parsePolicy(sf({ warehouse: "compute wh" }), ref), /warehouse should be/);
  assert.throws(() => parsePolicy(sf({ account: "https://acme.snowflakecomputing.com" }), ref), /account should be/);
  assert.throws(() => parsePolicy(sf({}, [{ group: "everyone", connector: "sf", resources: ["orders"], access: "write" }]), ref), /read-only/);
});

test("a parsed policy goes back into the file's words and parses the same, every kind (as the cloud-side apply checks it)", () => {
  const all = {
    connectors: {
      ...file.connectors,
      mine: { name: "CRM", kind: "api", base_url: "https://api.crm.example", credentials: "per-person", oauth: { authorize_url: "https://crm.example/oauth/authorize", token_url: "https://api.crm.example/oauth/token", client_id: "1a2b3c4d-0000" }, secret: "crm-oauth", resources: { interviews: "/interviews" } },
      bq: { name: "BigQuery", kind: "bigquery", dataset: "acme-data.analytics" },
      sf: { name: "Snowflake", kind: "snowflake", secret: "sf-key", account: "acme-analytics", user: "KURIKO", warehouse: "WH", database: "DB" },
    },
  };
  const s = parsePolicy(all, (name) => `projects/acme-1/secrets/${name}`);
  const again = parsePolicy({ connectors: Object.fromEntries(s.connectors.map((c) => [c.id, fileConnector(c)])) }, (r) => r);
  assert.deepEqual(again.connectors, s.connectors);
});

test("reviews: changes everyone would see wait for an admin unless the file turns that off", () => {
  // No setting: on, as before the setting existed.
  assert.equal(parsePolicy({}, ref).reviews, "org-wide");
  assert.equal(parsePolicy({ reviews: "org-wide" }, ref).reviews, "org-wide");
  assert.equal(parsePolicy({ reviews: "off" }, ref).reviews, "off");
  for (const bad of ["no", false, "all", ["off"]])
    assert.throws(() => parsePolicy({ reviews: bad }, ref), (e: PolicyFileError) => e.problems.some((p) => /reviews should be org-wide or off/.test(p)), String(bad));
  // A policy stored before the setting existed reads as on.
  assert.equal(normalize({ roles: [], connectors: [], grants: [], clients: [] } as unknown as PolicyState).reviews, "org-wide");
  // Turning it off or on is a change the plan shows, in plain words.
  const on = parsePolicy({}, ref);
  const off = parsePolicy({ reviews: "off" }, ref);
  const changes = diffPolicy(on, off);
  assert.deepEqual(changes, [{ kind: "reviews", op: "change", from: "org-wide", to: "off" }]);
  assert.match(describeChange(changes[0]!), /owners publish and share org-wide tools without an admin's review/);
  assert.match(describeChange(diffPolicy(off, on)[0]!), /an admin reviews changes everyone would see/);
  assert.deepEqual(diffPolicy(off, off), []);
});

test("analytics: owners and admins see people unless the file says teams or off", () => {
  assert.equal(parsePolicy({}, ref).analytics, "people");
  for (const v of ["people", "teams", "off"] as const) assert.equal(parsePolicy({ analytics: v }, ref).analytics, v);
  for (const bad of ["on", true, "everyone", ["teams"]])
    assert.throws(() => parsePolicy({ analytics: bad }, ref), (e: PolicyFileError) => e.problems.some((p) => /analytics should be people, teams or off/.test(p)), String(bad));
  // A policy stored before the setting existed reads as people.
  assert.equal(normalize({ roles: [], connectors: [], grants: [], clients: [] } as unknown as PolicyState).analytics, "people");
  const people = parsePolicy({}, ref);
  const teams = parsePolicy({ analytics: "teams" }, ref);
  const off = parsePolicy({ analytics: "off" }, ref);
  assert.deepEqual(diffPolicy(people, teams), [{ kind: "analytics", op: "change", from: "people", to: "teams" }]);
  assert.match(describeChange(diffPolicy(people, teams)[0]!), /nobody sees individuals/);
  assert.match(describeChange(diffPolicy(people, off)[0]!), /stops recording/);
  assert.match(describeChange(diffPolicy(off, people)[0]!), /owners and admins see who/);
});

test("usage_report is on unless the file turns it off, and a plan says what changes", () => {
  assert.equal(parsePolicy(file, ref).usageReport, "on");
  const off = parsePolicy({ ...file, usage_report: "off" }, ref);
  assert.equal(off.usageReport, "off");
  assert.equal(parsePolicy({ ...file, usage_report: "on" }, ref).usageReport, "on");
  // Anything else is refused: a typo must never read as either.
  for (const bad of [false, true, "Off", "no", "", {}]) {
    assert.throws(() => parsePolicy({ ...file, usage_report: bad }, ref), /usage_report should be on or off/, JSON.stringify(bad));
  }
  const changes = diffPolicy(parsePolicy(file, ref), off);
  assert.deepEqual(changes, [{ kind: "usage_report", op: "change", from: "on", to: "off" }]);
  assert.match(describeChange(changes[0]!), /usage report off: nothing about this install's use is sent/);
  // State from before the setting existed.
  const { usageReport: _, ...old } = off;
  assert.equal(normalize(old as PolicyState).usageReport, "on");
});

test("max_records_per_day is 1000 unless set: a whole number or unlimited", () => {
  const unset = parsePolicy(file, ref);
  assert.equal(unset.maxRecordsPerDay, 1000);
  for (const n of [0, 25000, "unlimited"]) assert.equal(parsePolicy({ ...file, max_records_per_day: n }, ref).maxRecordsPerDay, n);
  for (const bad of [-1, 1.5, "5000", "off", false, Infinity, 1e20, {}])
    assert.throws(() => parsePolicy({ ...file, max_records_per_day: bad }, ref), /max_records_per_day should be a whole number/, String(bad));
  const changes = diffPolicy(unset, parsePolicy({ ...file, max_records_per_day: "unlimited" }, ref));
  assert.deepEqual(changes, [{ kind: "max_records_per_day", op: "change", from: 1000, to: "unlimited" }]);
  assert.match(describeChange(changes[0]!), /1000 → unlimited/);
});

test("a whole policy written back out as a file reads the same, with settings at their default left out", () => {
  const defaults = parsePolicy({ roles: { "a@acme.com": "Admin" } }, (r) => r);
  assert.deepEqual(parsePolicy(policyToFile(defaults), (r) => r), defaults);
  assert.deepEqual(Object.keys(policyToFile(defaults)), ["roles", "connectors", "access", "clients"]);
  const set = parsePolicy(
    {
      connectors: { db: { name: "DB", kind: "postgres", secret: "projects/acme-1/secrets/db-url", schema: "public" } },
      access: [{ group: "everyone", connector: "db", resources: ["deals"], access: "read", mask: ["email"], rows: { rep: "$me" } }],
      clients: [], reviews: "off", analytics: "teams", usage_report: "off", max_records_per_day: 0,
    },
    (r) => r,
  );
  assert.deepEqual(parsePolicy(policyToFile(set), (r) => r), set);
});
