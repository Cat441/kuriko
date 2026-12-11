import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { azureDatabaseUrl, passwordInUrl, ownerDatabaseUrl } from "./config.ts";
import { KURIKO_SECRETS, azureDbPasswordCommand, dbPasswordCommand, isInstanceName, ownerSecretBlocked } from "./secrets.ts";

const where = { project: "acme-kuriko", region: "europe-west2", dbInstanceName: "kuriko" };

test("the secrets made are the ones the module reads by name", () => {
  const tf = readFileSync(new URL("../../../infra/terraform/gcp/main.tf", import.meta.url), "utf8");
  const read = [...tf.matchAll(/data "google_secret_manager_secret" "(?:database_url|auth_secret|gateway_database_url|web_database_url)" \{\s*secret_id\s*=\s*"([^"]+)"/g)].map((m) => m[1]).sort();
  assert.equal(read.length, 4);
  assert.deepEqual(KURIKO_SECRETS.map((s) => s.name).sort(), read);
});

test("Cloud SQL instance names", () => {
  for (const ok of ["kuriko", "kuriko-1", "acme-kuriko-prod"]) assert.ok(isInstanceName(ok), ok);
  for (const bad of ["", "Kuriko", "1kuriko", "kuriko_1", "kuriko.1", "a".repeat(98)]) assert.equal(isInstanceName(bad), false, bad);
});

test("an owner secret isn't made for a database that already has a password", () => {
  assert.equal(ownerSecretBlocked(where, false, []), null, "no database yet: fine");
  assert.equal(ownerSecretBlocked(where, true, ["kuriko"]), null, "the secret is there: nothing to make");
  assert.equal(ownerSecretBlocked(where, false, ["other"]), null, "a different instance in the project");
  assert.match(ownerSecretBlocked(where, false, ["kuriko"]) ?? "", /already exists, but kuriko-database-url doesn't/);
});

test("the password command reads the secret by name and yields the password the URL holds", () => {
  const cmd = dbPasswordCommand("acme-kuriko");
  assert.match(cmd, /--secret=kuriko-database-url --project=acme-kuriko/);
  const password = "a".repeat(40);
  const url = ownerDatabaseUrl(where, password);
  // Run the same sed the command uses, on the URL, in place of gcloud.
  const sed = /\| (sed -E .+)\)"$/.exec(cmd)![1]!;
  const out = execFileSync("sh", ["-c", `printf '%s' "$URL" | ${sed}`], { env: { ...process.env, URL: url }, encoding: "utf8" });
  assert.equal(out.trim(), password);
  assert.equal(out.trim(), passwordInUrl(url), "the same answer as the CLI's own reading of it");
});

test("on Azure, the password command reads the owner's URL from the vault and yields its password", () => {
  const cmd = azureDbPasswordCommand("acme-kuriko");
  assert.match(cmd, /az keyvault secret show --vault-name acme-kuriko --name kuriko-database-url --query value -o tsv/);
  const password = "b".repeat(40);
  const url = azureDatabaseUrl("acme-kuriko", "kuriko", password);
  assert.equal(url, `postgres://kuriko:${password}@acme-kuriko.postgres.database.azure.com:5432/kuriko?sslmode=require`);
  const sed = /\| (sed -E .+)\)"$/.exec(cmd)![1]!;
  const out = execFileSync("sh", ["-c", `printf '%s' "$URL" | ${sed}`], { env: { ...process.env, URL: url }, encoding: "utf8" });
  assert.equal(out.trim(), password);
  assert.equal(out.trim(), passwordInUrl(url));
});

test("Azure database URLs are made only from plain names and long passwords", () => {
  for (const [server, role, pw] of [["Acme", "kuriko", "a".repeat(40)], ["acme.evil.com", "kuriko", "a".repeat(40)], ["acme", "kuriko;drop", "a".repeat(40)], ["acme", "kuriko", "short"]])
    assert.throws(() => azureDatabaseUrl(server!, role!, pw!), `${server} ${role}`);
});

test("the Azure module's database server is the one the URLs name by default", () => {
  const tf = readFileSync(new URL("../../../infra/terraform/azure/main.tf", import.meta.url), "utf8");
  assert.match(tf, /db_server\s*=\s*coalesce\(var\.db_server_name, "\$\{var\.name\}-kuriko"\)/, "the help says <name>-kuriko");
});
