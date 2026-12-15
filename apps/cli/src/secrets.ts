// kuriko secrets: makes Kuriko's own secrets in an install's Secret Manager, for a team that applies
// the Terraform module from its own pipeline instead of running kuriko install. The module reads these
// by name before it can apply, and their values must never pass through Terraform, so they're made
// here, the way the installer makes them. Safe to run again: a secret that exists is never replaced.
import { randomBytes } from "node:crypto";
import {
  AUTH_SECRET, DATABASE_URL_SECRET, DEFAULT_REGION, isProjectId, isRegion, ownerDatabaseUrl, roleDatabaseUrl, APP_DB_ROLES, awsDatabaseUrl, azureDatabaseUrl, type Answers,
} from "./config.ts";
import * as aws from "./aws.ts";
import * as azure from "./azure.ts";
import * as gcp from "./gcp.ts";
import { bold, dim, done, say, spinning, step } from "./ui.ts";

type Where = Pick<Answers, "project" | "region" | "dbInstanceName">;

/** Cloud SQL's rule for an instance name: lowercase letters, digits and hyphens, starting with a letter. */
export const isInstanceName = (s: string) => /^[a-z][a-z0-9-]{0,96}$/.test(s);

/** The secrets Kuriko makes, in the order they're made, and what each is for. */
export const KURIKO_SECRETS = [
  { name: DATABASE_URL_SECRET, what: "the database owner's sign-in" },
  { name: AUTH_SECRET, what: "kuriko-web's auth secret" },
  ...APP_DB_ROLES.map((r) => ({ name: r.secret, what: `${r.who}'s own database sign-in` })),
] as const;

/**
 * What to run to give Terraform the owner's database password (the `db_password` setting), read from
 * the secret so it's never typed or stored. Write-only in the module: it's sent to Cloud SQL once and
 * never reaches state. Meant for a shell or a pipeline step before `terraform apply`.
 */
export function dbPasswordCommand(project: string): string {
  return `export TF_VAR_db_password="$(gcloud secrets versions access latest --secret=${DATABASE_URL_SECRET} --project=${project} | sed -E 's|^postgres://[^:]+:([A-Za-z0-9]+)@.*|\\1|')"`;
}

/** Why the owner's secret can't be made now, or null if it can: a database already has a password we don't know. */
export function ownerSecretBlocked(a: Where, haveOwnerSecret: boolean, instances: readonly string[]): string | null {
  if (haveOwnerSecret || !instances.includes(a.dbInstanceName)) return null;
  return (
    `The database ${a.dbInstanceName} in ${a.project} already exists, but ${DATABASE_URL_SECRET} doesn't. ` +
    `A new one would hold a password the database doesn't have, and Kuriko would be locked out of it. ` +
    `Restore the secret, or pick a different database name (--db-instance).`
  );
}

export interface SecretsResult {
  made: string[];
  kept: string[];
}

/**
 * Makes each of Kuriko's secrets that isn't there yet, with values from the installer's own builders so an
 * install made this way is the same as one the installer makes. Values go to gcloud on stdin: never to disk,
 * an argument, or Terraform. Never rotates or replaces one that exists.
 */
export async function ensureKurikoSecrets(a: Where): Promise<SecretsResult> {
  const have = new Map<string, boolean>();
  for (const s of KURIKO_SECRETS) have.set(s.name, (await gcp.secretHasVersion(a.project, s.name)) === true);
  const blocked = ownerSecretBlocked(a, have.get(DATABASE_URL_SECRET)!, (await gcp.sqlInstances(a.project)).map((i) => i.name));
  if (blocked) throw new Error(blocked);

  const made: string[] = [];
  const store = async (name: string, value: string) => {
    await gcp.storeSecret(a.project, name, value, "managed-by=kuriko");
    made.push(name);
  };
  if (!have.get(DATABASE_URL_SECRET)) await store(DATABASE_URL_SECRET, ownerDatabaseUrl(a, randomBytes(20).toString("hex")));
  if (!have.get(AUTH_SECRET)) await store(AUTH_SECRET, randomBytes(36).toString("base64url"));
  for (const r of APP_DB_ROLES) if (!have.get(r.secret)) await store(r.secret, roleDatabaseUrl(a, r.role, randomBytes(20).toString("hex")));
  return { made, kept: KURIKO_SECRETS.map((s) => s.name).filter((n) => !made.includes(n)) };
}

/** As dbPasswordCommand, for Azure: the password from the owner's URL in Kuriko's vault. */
export function azureDbPasswordCommand(vault: string): string {
  return `export TF_VAR_db_password="$(az keyvault secret show --vault-name ${vault} --name ${DATABASE_URL_SECRET} --query value -o tsv | sed -E 's|^postgres://[^:]+:([A-Za-z0-9]+)@.*|\\1|')"`;
}

/** As ensureKurikoSecrets, in an Azure install's Key Vault, for the module's database server. */
export async function ensureAzureSecrets(a: { subscription: string; vault: string; dbServer: string }): Promise<SecretsResult> {
  const have = new Map<string, boolean>();
  for (const s of KURIKO_SECRETS) have.set(s.name, await azure.secretExists(a.vault, s.name));
  if (!have.get(DATABASE_URL_SECRET) && (await azure.postgresServers(a.subscription)).includes(a.dbServer))
    throw new Error(
      `The database server ${a.dbServer} already exists, but ${DATABASE_URL_SECRET} isn't in ${a.vault}. ` +
        `A new one would hold a password the server doesn't have, and Kuriko would be locked out of it. ` +
        `Restore the secret, or pick a different server name (--db-server, and the module's db_server_name).`,
    );
  const made: string[] = [];
  const store = async (name: string, value: string) => {
    await azure.storeSecret(a.vault, name, value);
    made.push(name);
  };
  const password = () => randomBytes(20).toString("hex");
  if (!have.get(DATABASE_URL_SECRET)) await store(DATABASE_URL_SECRET, azureDatabaseUrl(a.dbServer, "kuriko", password()));
  if (!have.get(AUTH_SECRET)) await store(AUTH_SECRET, randomBytes(36).toString("base64url"));
  for (const r of APP_DB_ROLES) if (!have.get(r.secret)) await store(r.secret, azureDatabaseUrl(a.dbServer, r.role, password()));
  return { made, kept: KURIKO_SECRETS.map((s) => s.name).filter((n) => !made.includes(n)) };
}

async function azureSecrets(opts: { subscription?: string; vault?: string; dbServer?: string }) {
  const { subscription, vault, dbServer } = opts;
  if (!subscription || !azure.isSubscriptionId(subscription)) throw new Error("Say which Azure subscription: kuriko secrets --cloud azure --subscription <id> --vault <name> --db-server <name>");
  if (!vault || !azure.isVaultName(vault)) throw new Error("Say which Key Vault holds Kuriko's secrets: --vault <name> (the module's key_vault_id).");
  if (!dbServer || !azure.isPostgresServerName(dbServer)) throw new Error("Say the database server's name: --db-server <name> (the module's db_server_name, or <name>-kuriko).");
  await azure.requireSignIn();
  step(`Kuriko's own secrets in ${vault}`);
  say(dim(`  For the Terraform module's database server ${dbServer}: the URLs name it, so they have to match.`));
  const r = await spinning("Making what's missing", () => ensureAzureSecrets({ subscription, vault, dbServer }));
  for (const s of KURIKO_SECRETS) done(`${s.name} ${dim(`(${s.what}; ${r.made.includes(s.name) ? "made" : "already there, left as it is"})`)}`);
  say("");
  say(`  Before ${bold("terraform apply")}, give Terraform the database password (it's sent to the database once and never kept in state):`);
  say(`    ${azureDbPasswordCommand(vault)}`);
  say(dim("  A pipeline runs the same line in the step before apply. Nothing here changes a secret that already exists."));
}

/**
 * As ensureKurikoSecrets, in Secrets Manager in the install's account and region, for the module's database
 * (db.<prefix>.internal). The module reads the owner's password from its secret itself, so nothing else is needed.
 */
export async function ensureAwsSecrets(a: aws.AwsInstall, deps: aws.AwsDeps = {}): Promise<SecretsResult> {
  const have = new Map<string, boolean>();
  for (const s of KURIKO_SECRETS) {
    const state = await aws.secretState(a, s.name, deps);
    if (state === "deleted")
      throw new Error(`${s.name} is scheduled for deletion in Secrets Manager. Restore it (aws secretsmanager restore-secret --secret-id ${s.name}), or delete it for good, then run this again.`);
    have.set(s.name, state === "exists");
  }
  if (!have.get(DATABASE_URL_SECRET) && (await aws.databaseExists(a, deps)))
    throw new Error(
      `The database ${a.prefix} already exists in ${a.region}, but ${DATABASE_URL_SECRET} doesn't. ` +
        `A new one would hold a password the database doesn't have, and Kuriko would be locked out of it. ` +
        `Restore the secret, or use a different prefix.`,
    );
  const made: string[] = [];
  const store = async (name: string, value: string) => {
    await aws.createSecret(a, name, value, deps);
    made.push(name);
  };
  const password = () => randomBytes(20).toString("hex");
  if (!have.get(DATABASE_URL_SECRET)) await store(DATABASE_URL_SECRET, awsDatabaseUrl(a.prefix, "kuriko", password()));
  if (!have.get(AUTH_SECRET)) await store(AUTH_SECRET, randomBytes(36).toString("base64url"));
  for (const r of APP_DB_ROLES) if (!have.get(r.secret)) await store(r.secret, awsDatabaseUrl(a.prefix, r.role, password()));
  return { made, kept: KURIKO_SECRETS.map((s) => s.name).filter((n) => !made.includes(n)) };
}

async function awsSecrets(opts: { region?: string; prefix?: string; project?: string; subscription?: string; vault?: string; dbServer?: string; dbInstance?: string }) {
  if (opts.project || opts.subscription || opts.vault || opts.dbServer || opts.dbInstance) throw new Error("On AWS, say --region and --prefix (the module's) only.");
  const region = opts.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
  const prefix = opts.prefix ?? "kuriko";
  if (!region || !aws.isAwsRegion(region)) throw new Error("Say which AWS region: kuriko secrets --cloud aws --region <region> --prefix <prefix>");
  if (!aws.isPrefix(prefix)) throw new Error(`${prefix} isn't a module prefix: 3 to 20 lowercase letters, digits and hyphens, starting with a letter.`);
  const a: aws.AwsInstall = { cloud: "aws", region, prefix };
  await aws.requireSignIn();
  step(`Kuriko's own secrets in Secrets Manager (${region})`);
  say(dim(`  For the Terraform module with prefix = "${prefix}": the database URLs name db.${prefix}.internal, so they have to match.`));
  const r = await spinning("Making what's missing", () => ensureAwsSecrets(a));
  for (const s of KURIKO_SECRETS) done(`${s.name} ${dim(`(${s.what}; ${r.made.includes(s.name) ? "made" : "already there, left as it is"})`)}`);
  say("");
  say(dim("  The module reads the database password from kuriko-database-url itself (it's sent to the database and never kept in state)."));
  say(dim("  Nothing here changes a secret that already exists."));
}

export async function secrets(opts: { cloud?: string; project?: string; region?: string; dbInstance?: string; subscription?: string; vault?: string; dbServer?: string; prefix?: string }) {
  if (opts.cloud === "azure") return azureSecrets(opts);
  if (opts.cloud === "aws") return awsSecrets(opts);
  if (opts.cloud && opts.cloud !== "gcp") throw new Error(`--cloud is gcp (the default), azure or aws, not ${opts.cloud}.`);
  if (opts.prefix) throw new Error("--prefix is for AWS: add --cloud aws.");
  const { project, region = DEFAULT_REGION, dbInstance = "kuriko" } = opts;
  if (!project || !isProjectId(project)) throw new Error("Say which Google Cloud project: kuriko secrets --project <project-id>");
  if (!isRegion(region)) throw new Error(`${region} isn't a region (like europe-west2).`);
  if (!isInstanceName(dbInstance)) throw new Error(`${dbInstance} isn't a Cloud SQL instance name (lowercase letters, digits and hyphens, starting with a letter).`);

  await gcp.requireSignIn({ gcloudOnly: true });
  step(`Kuriko's own secrets in ${project}`);
  say(dim(`  For the Terraform module with region = ${region} and db_instance_name = ${dbInstance}: the URLs name both, so they have to match.`));
  const r = await spinning("Making what's missing", () => ensureKurikoSecrets({ project, region, dbInstanceName: dbInstance }));
  for (const s of KURIKO_SECRETS) done(`${s.name} ${dim(`(${s.what}; ${r.made.includes(s.name) ? "made" : "already there, left as it is"})`)}`);
  say("");
  say(`  Before ${bold("terraform apply")}, give Terraform the database password (it's sent to Cloud SQL once and never kept in state):`);
  say(`    ${dbPasswordCommand(project)}`);
  say(dim("  A pipeline runs the same line in the step before apply. Nothing here changes a secret that already exists."));
}
