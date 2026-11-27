import { test } from "node:test";
import assert from "node:assert/strict";
import { datasetsOf, readPolicyFile, renderPolicyFile } from "./policy.ts";
import { datasetConnectorId, snowflakeSetupSql } from "./warehouse.ts";

const base = { project: "acme-1", adminsGroup: "a@acme.com", buildersGroup: "b@acme.com" };

test("no warehouse: the file has no data sources, as before", () => {
  const s = readPolicyFile(renderPolicyFile({ ...base, warehouse: { kind: "none" } }), "acme-1");
  assert.deepEqual(s.connectors, []);
});

test("BigQuery at install: one data source per dataset, read with Kuriko's own identity, granted to nobody yet", () => {
  const text = renderPolicyFile({ ...base, warehouse: { kind: "bigquery", project: "acme-data", datasets: ["sales", "Finance_2024"] } });
  const s = readPolicyFile(text, "acme-1");
  assert.deepEqual(s.connectors.map((c) => [c.id, c.mode, c.secretRef, c.config]), [
    ["bq-finance-2024", "identity", null, { dataset: "Finance_2024", project: "acme-data" }],
    ["bq-sales", "identity", null, { dataset: "sales", project: "acme-data" }],
  ]);
  assert.deepEqual(s.grants, []);
  assert.deepEqual(datasetsOf(s, "acme-1"), ["acme-data.Finance_2024", "acme-data.sales"]);
  // The example grant names the first data source; written under access, it gives that group every table.
  const id = /data@example\.com\n# {5}connector: (\S+)$/m.exec(text)![1];
  assert.equal(id, "bq-sales"); // the first dataset picked
  const granted = text.replace("access: []", `access:\n  - group: data@example.com\n    connector: ${id}\n    resources: ["*"]\n    access: read`);
  assert.deepEqual(readPolicyFile(granted, "acme-1").grants.map((g) => [g.group, g.connector, g.resources]), [["data@example.com", "bq-sales", ["*"]]]);
});

test("BigQuery in the install's own project: no project line, the dataset is the install's", () => {
  const s = readPolicyFile(renderPolicyFile({ ...base, warehouse: { kind: "bigquery", project: "acme-1", datasets: ["sales"] } }), "acme-1");
  assert.deepEqual(s.connectors[0]!.config, { dataset: "sales" });
  assert.deepEqual(datasetsOf(s, "acme-1"), ["acme-1.sales"]);
});

test("Snowflake at install: account, user, role and schema, with the key named by its secret", () => {
  const w = { kind: "snowflake" as const, account: "acme-analytics", user: "KURIKO_READER", role: "KURIKO_READ", warehouse: "COMPUTE_WH", database: "ANALYTICS", schema: "PUBLIC", secret: "snowflake-kuriko-key" };
  const s = readPolicyFile(renderPolicyFile({ ...base, warehouse: w }), "acme-1");
  assert.deepEqual(s.connectors, [{
    id: "snowflake", name: "ANALYTICS (Snowflake)", kind: "snowflake", mode: "service", secretRef: "projects/acme-1/secrets/snowflake-kuriko-key",
    config: { account: "acme-analytics", database: "ANALYTICS", role: "KURIKO_READ", schema: "PUBLIC", user: "KURIKO_READER", warehouse: "COMPUTE_WH" },
  }]);
});

test("dataset ids fit policy.yaml's connector ids; Snowflake setup is a read-only role and a key-pair user", () => {
  assert.equal(datasetConnectorId("Analytics_Prod"), "bq-analytics-prod");
  assert.match(datasetConnectorId("a".repeat(80)), /^[a-z][a-z0-9-]{1,30}$/);
  const sql = snowflakeSetupSql({ user: "KURIKO_READER", role: "KURIKO_READ", warehouse: "WH", database: "DB", schema: "PUBLIC", publicKey: "MIIB" });
  assert.ok(sql.includes("GRANT SELECT ON ALL TABLES IN SCHEMA DB.PUBLIC TO ROLE KURIKO_READ;"));
  assert.ok(sql.includes("ALTER USER KURIKO_READER SET RSA_PUBLIC_KEY = 'MIIB';"));
  assert.ok(!sql.some((l) => /OWNERSHIP|INSERT|UPDATE|DELETE|ALL PRIVILEGES/.test(l)));
});
