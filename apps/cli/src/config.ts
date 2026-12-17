// What an install is made of, as pure functions: the admin's answers, the Terraform config they
// turn into, and the rules for names and plans. No I/O here, so it's all unit-tested.

import type { Warehouse } from "./warehouse.ts";

export interface Answers {
  /** Where Kuriko runs. Missing in installs made before it was asked (Google Cloud). */
  host?: "gcp" | "azure" | "aws";
  /** Where an Azure install is, and the names it uses (host "azure"). `project` is then its short name, `region` its location. */
  azure?: AzureAnswers;
  /** An AWS install's account, names and sign-in (host "aws"). `project` is then the module's prefix, `region` its region. */
  aws?: AwsAnswers;
  /**
   * Where people sign in: Google Workspace (groups looked up in Workspace), or any other OIDC provider
   * (Okta, Entra, …) that puts groups in the sign-in token. Missing means Google Workspace.
   */
  sso?: "google-workspace" | "oidc";
  /** The OIDC provider, when sso is "oidc". Its client ID is idpClientId; its secret is in Secret Manager. */
  idp?: OidcIdp;
  /**
   * Set when Kuriko runs this install for a customer, in a project of Kuriko's own (kuriko managed),
   * instead of the customer running it in theirs.
   */
  managed?: ManagedCustomer;
  project: string;
  region: string;
  /** The Google Workspace domain whose people sign in. */
  domain: string;
  /** Who ran the install; checked to be in the admins group. */
  adminEmail: string;
  adminsGroup: string;
  buildersGroup: string;
  /** Set once the admin has chosen the two groups (existing ones, or new kuriko-* ones). */
  groupsChosen?: boolean;
  /** Fixed once the database exists. */
  dbInstanceName: string;
  idpClientId?: string;
  /**
   * MCP clients people may connect with (known names, e.g. claude-code, codex), chosen at install
   * and written into policy.yaml. Missing in installs made before it was asked.
   */
  clients?: string[];
  /**
   * The data warehouse chosen at install (BigQuery, Snowflake or none), written into policy.yaml as
   * connectors. No secrets: Snowflake's key is in Secret Manager. Missing in installs made before it was asked.
   */
  warehouse?: Warehouse;
  /** Username for Kuriko's private image registry (release installs). The token is in Secret Manager. */
  releaseUsername?: string;
  /**
   * Tags on the gateway's service, each one tool's own address. Only ever added to (a tool may hold
   * any of them); install and upgrade keep enough free (topUpAddressTags). Missing in installs made
   * before tools had their own addresses.
   */
  toolAddressTags?: string[];
  /**
   * How many times the owner database user's password has been set from outside Terraform (kuriko
   * install makes 1). Missing in installs from before Kuriko's secrets left Terraform state: their
   * next upgrade makes new ones (DATABASE_URL and the auth secret) and sets this.
   */
  dbPasswordVersion?: number;
  /**
   * False while an upgrade is moving an install's database password out of Terraform state: the old
   * password stays through the switch and is rotated after it. Missing means done (or never needed).
   */
  secretsRotated?: boolean;
}

export interface AzureAnswers {
  subscription: string;
  /** The Entra tenant people sign in with: the subscription's own. */
  tenant: string;
  resourceGroup: string;
  toolsResourceGroup: string;
  /** Kuriko's Key Vault, made by kuriko install. */
  vault: string;
  /** The storage account holding Terraform's state. */
  stateAccount: string;
  /** The Entra sign-in app's object ID, once kuriko install made it (null: registered by hand). */
  signInApp?: string | null;
  /** The two groups' display names, for messages (policy.yaml names them by object ID). */
  adminsName?: string;
  buildersName?: string;
  /** The module's tool_address_count: only ever raised. */
  toolAddressCount: number;
  /** The module's data_source_secrets: the secrets policy.yaml names, which the gateway may read. */
  dataSourceSecrets?: DataSourceSecret[];
}

export interface AwsAnswers {
  /** The account it's in: Terraform refuses to apply anywhere else. */
  account: string;
  /** Terraform's state: an S3 bucket kuriko install made. */
  stateBucket: string;
  /** Where people sign in, where Claude connects, and the tools' own domain (a site apart). */
  domains: { web: string; gateway: string; tools: string };
  /** Route 53 zones: `web` holds the web and gateway names, `tools` the tools domain. */
  zones: { web: string; tools: string };
  /** Origins the IdP keeps endpoints on besides its issuer's, from its discovery document. */
  trustedOrigins: string[];
  /** The module's data_source_secrets: names in this account and region, or full ARNs. */
  dataSourceSecrets?: string[];
  /** Development only: images built from a checkout and pushed by hand under kuriko_version (release.copy = false). */
  pushedImages?: boolean;
}

/** A secret the gateway may read: by name in Kuriko's own vault, or in another vault by its resource id. */
export interface DataSourceSecret {
  name: string;
  keyVaultId?: string;
}

/** The module's data_source_secrets, as main.tf writes it. */
export function dataSourceSecretsSetting(list: readonly DataSourceSecret[]): string {
  const items = [...list]
    .sort((x, y) => (x.keyVaultId ?? "").localeCompare(y.keyVaultId ?? "") || x.name.localeCompare(y.name))
    .map((s) => (s.keyVaultId ? `{ name = ${q(s.name)}, key_vault_id = ${q(s.keyVaultId)} }` : `{ name = ${q(s.name)} }`));
  return `data_source_secrets = [${items.join(", ")}]`;
}

const SECRETS_SETTING = /^(\s*)data_source_secrets\s*=\s*\[([\s\S]*?)\]/m;

/**
 * The data_source_secrets a main.tf has, so a list someone added by hand isn't lost when the file is
 * written again. Null if main.tf has no such setting, or one this can't read (a variable, say).
 */
export function readDataSourceSecrets(mainTf: string): DataSourceSecret[] | null {
  const m = SECRETS_SETTING.exec(mainTf);
  if (!m) return null;
  const body = m[2]!.replace(/#.*$/gm, "");
  const items = [...body.matchAll(/\{([^}]*)\}/g)].map((x) => x[1]!);
  if (body.replace(/\{[^}]*\}/g, "").replace(/[\s,]/g, "")) return null;
  const out: DataSourceSecret[] = [];
  for (const it of items) {
    const name = /\bname\s*=\s*"([^"]+)"/.exec(it)?.[1];
    const vault = /\bkey_vault_id\s*=\s*"([^"]+)"/.exec(it)?.[1];
    if (!name) return null;
    out.push(vault ? { name, keyVaultId: vault } : { name });
  }
  return out;
}

/** main.tf with its data_source_secrets set to `list`, everything else in it left as it is. */
export function withDataSourceSecrets(mainTf: string, list: readonly DataSourceSecret[]): string {
  if (!SECRETS_SETTING.test(mainTf)) throw new Error("main.tf has no data_source_secrets setting in the Kuriko module to change.");
  return mainTf.replace(SECRETS_SETTING, (_all, indent: string) => `${indent}${dataSourceSecretsSetting(list)}`);
}

/** An Azure install's short name: the module's rule (it makes names that must be unique across Azure from it). */
export const isAzureName = (s: string) => /^[a-z][a-z0-9]{2,10}$/.test(s);

/**
 * The names an Azure install made from its short name uses. Registries, storage accounts, vaults and
 * database servers need names unique across all of Azure; the rest only within the subscription.
 */
export function azureNames(name: string) {
  if (!isAzureName(name)) throw new Error(`${name} isn't a short name: 3 to 11 lowercase letters and digits, starting with a letter.`);
  return {
    resourceGroup: `kuriko-${name}`,
    toolsResourceGroup: `kuriko-${name}-tools`,
    vault: `${name}-kuriko-kv`,
    stateAccount: `${name}kurikotf`,
    // The module's own defaults, checked before anything is made.
    registries: [`${name}kuriko`, `${name}kurikoimages`],
    storage: `${name}kuriko`,
    dbServer: `${name}-kuriko`,
  };
}

export const azureVaultId = (z: Pick<AzureAnswers, "subscription" | "resourceGroup" | "vault">) =>
  `/subscriptions/${z.subscription}/resourceGroups/${z.resourceGroup}/providers/Microsoft.KeyVault/vaults/${z.vault}`;

/** Entra's issuer for a tenant. */
export const entraIssuer = (tenant: string) => `https://login.microsoftonline.com/${tenant}/v2.0`;

/** Kuriko's registry as an Azure install's main.tf names it. */
export interface AzureRelease {
  registry: string;
  repository: string;
  username: string;
  reportId?: string;
}

/** An Azure install's Terraform root: the Azure module, its state in the install's own storage account. */
export function renderAzureMain(a: Answers & { azure: AzureAnswers }, moduleSource: string, release: AzureRelease): string {
  const z = a.azure;
  return `# Kuriko install for ${a.domain}, in Azure, written by \`kuriko install\`. Holds no secrets.
terraform {
  required_version = ">= 1.11"
  backend "azurerm" {
    subscription_id      = ${q(z.subscription)}
    resource_group_name  = ${q(z.resourceGroup)}
    storage_account_name = ${q(z.stateAccount)}
    container_name       = "tfstate"
    key                  = "kuriko.tfstate"
    use_azuread_auth     = true
  }
}

variable "kuriko_version" { type = string }
# Only while kuriko upgrade moves the database first: the new release, ahead of kuriko_version.
variable "migrate_version" {
  type    = string
  default = null
}
variable "idp_client_id" { type = string }${release.reportId ? `
# What kuriko-web sends its daily usage report with (docs/telemetry.md). Not a secret that opens
# anything: it can send reports, and can't pull images or be turned back into the access key.
variable "release_report_id" { type = string }` : ""}
# The owner database user's password, passed in by kuriko install and upgrade from Key Vault
# (kuriko-database-url) for each run. Write-only: never in this folder or Terraform state.
variable "db_password" {
  type      = string
  sensitive = true
  ephemeral = true
  default   = null
}
# Only \`kuriko destroy\` turns this off, for the one apply just before it deletes everything.
variable "deletion_protection" {
  type    = bool
  default = true
}

module "kuriko" {
  source                    = ${q(moduleSource)}
  subscription_id           = ${q(z.subscription)}
  name                      = ${q(a.project)}
  location                  = ${q(a.region)}
  resource_group_name       = ${q(z.resourceGroup)}
  tools_resource_group_name = ${q(z.toolsResourceGroup)}
  key_vault_id              = ${q(azureVaultId(z))}
  db_password               = var.db_password
  deletion_protection       = var.deletion_protection

  release = {
    version         = var.kuriko_version
    migrate_version = var.migrate_version
    registry        = ${q(release.registry)}
    repository      = ${q(release.repository)}
    username        = ${q(release.username)}${release.reportId ? `
    report_id       = var.release_report_id` : ""}
  }
  idp = {
    issuer    = ${q(entraIssuer(z.tenant))}
    client_id = var.idp_client_id
    domain    = ${q(a.domain)}
  }

  # Each tool's own address. Only ever raised: \`kuriko upgrade\` tops up the free ones.
  tool_address_count = ${z.toolAddressCount}
  # The secrets policy.yaml names for data sources: the gateway can read these and no others.
  ${dataSourceSecretsSetting(z.dataSourceSecrets ?? [])}
}

output "web_url" { value = module.kuriko.web_url }
output "mcp_url" { value = module.kuriko.mcp_url }
output "idp_redirect_uri" { value = module.kuriko.idp_redirect_uri }
output "migrate_job" { value = module.kuriko.migrate_job }
output "tool_pull_token" { value = module.kuriko.tool_pull_token }
`;
}

export function renderAzureTfvars(a: Pick<Answers, "idpClientId">, version: string, release: Pick<AzureRelease, "reportId">, migrateVersion?: string): string {
  return [
    `kuriko_version = ${q(version)}`,
    ...(migrateVersion ? [`migrate_version = ${q(migrateVersion)}`] : []),
    `idp_client_id  = ${q(a.idpClientId ?? "")}`,
    ...(release.reportId ? [`release_report_id = ${q(release.reportId)}`] : []),
    "",
  ].join("\n");
}

/** Where an AWS install keeps Terraform's state: a bucket name unique to its account, region and prefix. */
export const awsStateBucket = (prefix: string, account: string, region: string) => `${prefix}-tfstate-${account}-${region}`;

/** A domain name people type: lowercase letters, digits, hyphens and dots, with no scheme or path. */
export const isDomainName = (s: string) => /^(?=.{4,200}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(s);

/**
 * The origins sign-in has to be let call besides the issuer's own, from the IdP's discovery document:
 * where it keeps its token, userinfo and key endpoints (Cognito's are on another host). Throws if the
 * document isn't the issuer's, since sign-in would refuse it too.
 */
export function idpOrigins(issuer: string, doc: Record<string, unknown>): string[] {
  const want = issuer.replace(/\/$/, "");
  if (typeof doc.issuer !== "string" || doc.issuer.replace(/\/$/, "") !== want)
    throw new Error(`The discovery document at ${want}/.well-known/openid-configuration names another issuer (${String(doc.issuer)}). Use the issuer it names.`);
  const own = new URL(want).origin;
  const out = new Set<string>();
  for (const k of ["authorization_endpoint", "token_endpoint", "userinfo_endpoint", "jwks_uri"]) {
    const v = doc[k];
    if (typeof v !== "string") continue;
    const u = new URL(v);
    if (u.protocol !== "https:") throw new Error(`The IdP's ${k} isn't https (${v}).`);
    if (u.origin !== own) out.add(u.origin);
  }
  return [...out].sort();
}

/** The module's data_source_secrets on AWS, as main.tf writes it: names, or ARNs of secrets elsewhere. */
export const awsSecretsSetting = (list: readonly string[]) => `data_source_secrets = [${[...new Set(list)].sort().map(q).join(", ")}]`;

/** The data_source_secrets an AWS main.tf has (a list of strings), or null if it has none this can read. */
export function readAwsDataSourceSecrets(mainTf: string): string[] | null {
  const m = SECRETS_SETTING.exec(mainTf);
  if (!m) return null;
  const body = m[2]!.replace(/#.*$/gm, "");
  const items = [...body.matchAll(/"([^"\\]*)"/g)].map((x) => x[1]!);
  if (body.replace(/"[^"\\]*"/g, "").replace(/[\s,]/g, "")) return null;
  return items;
}

/** main.tf with its data_source_secrets set to `list` (AWS), everything else left as it is. */
export function withAwsDataSourceSecrets(mainTf: string, list: readonly string[]): string {
  if (!SECRETS_SETTING.test(mainTf)) throw new Error("main.tf has no data_source_secrets setting in the Kuriko module to change.");
  return mainTf.replace(SECRETS_SETTING, (_all, indent: string) => `${indent}${awsSecretsSetting(list)}`);
}

/** Kuriko's registry as an AWS install's main.tf names it; null when its images are pushed by hand (development). */
export interface AwsRelease {
  registry: string;
  repository: string;
  username: string;
  reportId?: string;
}

/**
 * An AWS install's Terraform root: the AWS module, its state in the install's own S3 bucket, and
 * providers that refuse to touch any account but the install's.
 */
export function renderAwsMain(a: Answers & { aws: AwsAnswers }, moduleSource: string, release: AwsRelease | null): string {
  const w = a.aws;
  if (!a.idp) throw new Error("This AWS install's answers don't say which sign-in provider (idp).");
  const provider = (alias: string | null, region: string) => `provider "aws" {${alias ? `
  alias               = ${q(alias)}` : ""}
  region              = ${q(region)}
  allowed_account_ids = [${q(w.account)}]
  default_tags {
    tags = { managed-by = "kuriko" }
  }
}`;
  return `# Kuriko install for ${a.domain}, in AWS, written by \`kuriko install\`. Holds no secrets.
terraform {
  required_version = ">= 1.11"
  required_providers {
    aws = { source = "hashicorp/aws", version = "6.75.0" }
  }
  backend "s3" {
    bucket       = ${q(w.stateBucket)}
    key          = "kuriko.tfstate"
    region       = ${q(a.region)}
    use_lockfile = true
  }
}

variable "kuriko_version" { type = string }
# Only while kuriko upgrade moves the database first: the new release, ahead of kuriko_version.
variable "migrate_version" {
  type    = string
  default = null
}
variable "idp_client_id" { type = string }${release?.reportId ? `
# What kuriko-web sends its daily usage report with (docs/telemetry.md). Not a secret that opens
# anything: it can send reports, and can't pull images or be turned back into the access key.
variable "release_report_id" { type = string }` : ""}
# Only \`kuriko destroy\` turns this off, for the one apply just before it deletes everything.
variable "deletion_protection" {
  type    = bool
  default = true
}

${provider(null, a.region)}

# CloudFront's certificate is made in us-east-1, whatever the region.
${provider("us_east_1", "us-east-1")}

module "kuriko" {
  source    = ${q(moduleSource)}
  providers = { aws = aws, aws.us_east_1 = aws.us_east_1 }

  prefix = ${q(a.project)}
  domains = {
    web     = ${q(w.domains.web)}
    gateway = ${q(w.domains.gateway)}
    tools   = ${q(w.domains.tools)}
  }
  dns                 = { zone_id = ${q(w.zones.web)}, tools_zone_id = ${q(w.zones.tools)} }
  deletion_protection = var.deletion_protection

  release = {
    version         = var.kuriko_version
    migrate_version = var.migrate_version${release ? `
    registry        = ${q(release.registry)}
    repository      = ${q(release.repository)}
    username        = ${q(release.username)}${release.reportId ? `
    report_id       = var.release_report_id` : ""}` : `
    copy            = false # development: images built from a checkout, pushed by hand`}
  }
  idp = {
    issuer          = ${q(a.idp.issuer)}
    client_id       = var.idp_client_id
    domain          = ${q(a.domain)}
    groups_claim    = ${q(a.idp.groupsClaim)}
    trusted_origins = [${w.trustedOrigins.map(q).join(", ")}]
  }

  # The secrets policy.yaml names for data sources: the gateway can read these and no others.
  ${awsSecretsSetting(w.dataSourceSecrets ?? [])}
}

output "web_url" { value = module.kuriko.web_url }
output "mcp_url" { value = module.kuriko.mcp_url }
output "idp_redirect_uri" { value = module.kuriko.idp_redirect_uri }
output "image_repository" { value = module.kuriko.image_repository }
output "migrate_log_group" { value = module.kuriko.migrate_log_group }
`;
}

export function renderAwsTfvars(a: Pick<Answers, "idpClientId">, version: string, release: Pick<AwsRelease, "reportId"> | null, migrateVersion?: string): string {
  return [
    `kuriko_version = ${q(version)}`,
    ...(migrateVersion ? [`migrate_version = ${q(migrateVersion)}`] : []),
    `idp_client_id  = ${q(a.idpClientId ?? "")}`,
    ...(release?.reportId ? [`release_report_id = ${q(release.reportId)}`] : []),
    "",
  ].join("\n");
}

export interface OidcIdp {
  /** Which kind, for the instructions shown (they all work the same way). */
  provider: "okta" | "entra" | "other";
  issuer: string;
  /** The token claim holding the person's groups. */
  groupsClaim: string;
}

export interface ManagedCustomer {
  /** The customer's name, as people there say it ("Acme"). */
  name: string;
  /** Who at the customer set it up with Kuriko, and gets the setup sheet. */
  contact: string;
  /** The Kuriko operator who created the install. */
  operator: string;
  /**
   * Set in a customer's own installs repo for an install Kuriko's provisioner runs (Managed by Kuriko):
   * which install it is, and where to reach it. Commands that change the install (policy, person,
   * secret) go through the provisioner, since the customer has no access to its project.
   */
  installId?: string;
  provisioner?: string;
  web?: string;
  mcp?: string;
}

/** Kuriko's provisioner. KURIKO_PROVISIONER_URL points a run at another (a test one, or a local one). */
export const PROVISIONER = (process.env.KURIKO_PROVISIONER_URL || "https://provision.kuriko.dev").replace(/\/$/, "");

/** An install's ID at the provisioner: letters, digits and dashes (a UUID today). */
export const isInstallId = (s: string) => /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(s);

/** An install Kuriko's provisioner runs, as its customer's installs repo has it. */
export type KurikoRun = Answers & { managed: ManagedCustomer & { installId: string; provisioner: string } };
export const isKurikoRun = (a: Answers): a is KurikoRun => !!a.managed?.installId && !!a.managed.provisioner;

/**
 * The Terraform module's idp block for an install. Google Workspace looks groups up at each sign-in;
 * other providers send them in the token.
 */
export function idpConfig(a: Pick<Answers, "sso" | "idp" | "domain">): { issuer: string; domain: string; groupsSource: "google-workspace" | "token"; groupsClaim?: string } {
  if ((a.sso ?? "google-workspace") === "google-workspace") return { issuer: "https://accounts.google.com", domain: a.domain, groupsSource: "google-workspace" };
  if (!a.idp) throw new Error("This install signs in with OIDC but its answers don't say which provider (idp).");
  return { issuer: a.idp.issuer, domain: a.domain, groupsSource: "token", groupsClaim: a.idp.groupsClaim };
}

/**
 * The gateway's and kuriko-web's own Postgres roles (packages/db/src/roles.ts), each with its URL in
 * a secret of its own (Terraform reads them by name, never their values).
 */
export const APP_DB_ROLES = [
  { role: "kuriko_gateway", secret: "kuriko-gateway-database-url", who: "the gateway" },
  { role: "kuriko_web", secret: "kuriko-web-database-url", who: "kuriko-web" },
] as const;
export const GATEWAY_DATABASE_URL_SECRET = APP_DB_ROLES[0].secret;
export const WEB_DATABASE_URL_SECRET = APP_DB_ROLES[1].secret;

/** An app role's database URL: its own role, through Cloud Run's Cloud SQL socket, like the owner's. */
export function roleDatabaseUrl(a: Pick<Answers, "project" | "region" | "dbInstanceName">, role: string, password: string) {
  if (!/^[a-z_]+$/.test(role)) throw new Error(`Not a role name: ${role}`);
  if (!/^[A-Za-z0-9]{32,}$/.test(password)) throw new Error("A database password must be 32+ letters and digits");
  return `postgres://${role}:${password}@/kuriko?host=/cloudsql/${a.project}:${a.region}:${a.dbInstanceName}`;
}

/** The gateway's database URL (see roleDatabaseUrl). */
export const gatewayDatabaseUrl = (a: Pick<Answers, "project" | "region" | "dbInstanceName">, password: string) => roleDatabaseUrl(a, APP_DB_ROLES[0].role, password);

/** The oldest Terraform the module works with: write-only attributes keep Kuriko's own secrets out of state. */
export const TERRAFORM_MIN = "1.11.0";

/** Whether a Terraform version (as `terraform -version -json` gives it) is at least TERRAFORM_MIN. */
export function terraformNewEnough(version: string): boolean {
  const n = (v: string) => v.replace(/^v/, "").split(/[.-]/).slice(0, 3).map((x) => Number.parseInt(x, 10) || 0);
  const [have, want] = [n(version), n(TERRAFORM_MIN)];
  for (let i = 0; i < 3; i++) if (have[i] !== want[i]) return have[i]! > want[i]!;
  return true;
}

/** Kuriko's own secrets, made by the CLI (never Terraform, so never in its state). */
/**
 * A database URL on Azure: the server's private address (only Kuriko's network resolves it), always
 * over TLS. The owner is kuriko, as Terraform makes it; each app has its own role.
 */
export function azureDatabaseUrl(server: string, role: string, password: string) {
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(server)) throw new Error(`Not a database server's name: ${server}`);
  if (!/^[a-z_]+$/.test(role)) throw new Error(`Not a role name: ${role}`);
  if (!/^[A-Za-z0-9]{32,}$/.test(password)) throw new Error("A database password must be 32+ letters and digits");
  return `postgres://${role}:${password}@${server}.postgres.database.azure.com:5432/kuriko?sslmode=require`;
}

/**
 * A database URL on AWS: the module's RDS instance by its private name, db.<prefix>.internal. Encrypted, but
 * the certificate isn't checked (no-verify): RDS's authority isn't one Node trusts, and it names RDS's own host.
 */
export function awsDatabaseUrl(prefix: string, role: string, password: string) {
  if (!/^[a-z][a-z0-9-]{1,18}[a-z0-9]$/.test(prefix)) throw new Error(`Not a module prefix: ${prefix}`);
  if (!/^[a-z_]+$/.test(role)) throw new Error(`Not a role name: ${role}`);
  if (!/^[A-Za-z0-9]{32,}$/.test(password)) throw new Error("A database password must be 32+ letters and digits");
  return `postgres://${role}:${password}@db.${prefix}.internal:5432/kuriko?sslmode=no-verify`;
}

export const DATABASE_URL_SECRET = "kuriko-database-url";
export const AUTH_SECRET = "kuriko-auth-secret";

/** The owner's database URL (the user Terraform makes, with the password the CLI made). */
export function ownerDatabaseUrl(a: Pick<Answers, "project" | "region" | "dbInstanceName">, password: string) {
  if (!/^[A-Za-z0-9]{32,}$/.test(password)) throw new Error("The database password must be 32+ letters and digits");
  return `postgres://kuriko:${password}@/kuriko?host=/cloudsql/${a.project}:${a.region}:${a.dbInstanceName}`;
}

/** What install and upgrade do with Kuriko's own secrets this run (see ownerSecretsPlan). */
export type OwnerSecretsPlan =
  /** A new install: make the database password and auth secret now, before Terraform. */
  | { kind: "fresh" }
  /** Nothing to rotate. `cleanup`: an earlier rotation left old versions (or signing keys) behind. */
  | { kind: "read"; cleanup: boolean }
  /**
   * Their values are in Terraform state (installs from before 0.12): the database keeps its current
   * password through the switch, so the running services keep working, and gets a new one after,
   * when only the migrate job uses it. `storeAuth`: the new auth secret still has to be made.
   */
  | { kind: "rotate"; storeAuth: boolean };

/**
 * Decides from what's stored (Secret Manager's enabled versions) and what the install's answers say,
 * so a run that stopped part-way picks up where it left off.
 */
export function ownerSecretsPlan(s: { dbPasswordVersion?: number; secretsRotated?: boolean; dbUrlVersions: number; authVersions: number }): OwnerSecretsPlan {
  if (s.dbUrlVersions === 0) return { kind: "fresh" };
  // Set by install, or by a 0.12 upgrade (one before secretsRotated existed rotated both at once).
  if (s.dbPasswordVersion && s.secretsRotated !== false) return { kind: "read", cleanup: s.dbUrlVersions > 1 || s.authVersions > 1 };
  return { kind: "rotate", storeAuth: s.authVersions <= 1 };
}

/** The password in a database URL this CLI made. */
export function passwordInUrl(url: string): string {
  const m = /^postgres:\/\/[^:@/]+:([A-Za-z0-9]+)@/.exec(url.trim());
  if (!m) throw new Error("The stored database URL isn't one Kuriko made (postgres://user:password@…)");
  return m[1]!;
}

/** Install and upgrade top the pool up once fewer than this many tool addresses are free... */
export const ADDRESSES_MIN_FREE = 100;
/**
 * ...to this many free. Each is a Cloud Run tag, out of 2,000 per project and region, shared with
 * previews (PREVIEWS_KEPT per tool): with 3 previews, an install holds about 450 tools.
 */
export const ADDRESSES_TOP_UP = 200;

/**
 * The pool of tool address tags with enough free: `pool` as it is (never a tag removed: a tool may
 * hold any of them), plus new ones when fewer than ADDRESSES_MIN_FREE aren't `taken`.
 */
export function topUpAddressTags(pool: readonly string[], taken: ReadonlySet<string>, newTag: () => string): string[] {
  const out = [...pool];
  let free = out.filter((t) => !taken.has(t)).length;
  if (free >= ADDRESSES_MIN_FREE) return out;
  const seen = new Set([...out, ...taken]);
  while (free < ADDRESSES_TOP_UP) {
    const t = newTag();
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    free++;
  }
  return out;
}

/**
 * An Azure install's tool_address_count with enough free: as it is while ADDRESSES_MIN_FREE of the
 * gateway's addresses (`pool`) aren't `taken`, else raised to bring the free ones to ADDRESSES_TOP_UP.
 * Never lowered: lowering it takes addresses away from the tools holding them.
 */
export function azureAddressCount(count: number, pool: readonly string[], taken: ReadonlySet<string>): number {
  const free = pool.filter((t) => !taken.has(t)).length;
  return free >= ADDRESSES_MIN_FREE ? count : count + ADDRESSES_TOP_UP - free;
}

/** How a release install reaches Kuriko's images. Null for development installs (built from source). */
export interface ReleaseImages {
  upstream: string;
  owner: string;
  username: string;
  tokenSecret: string;
  tokenVersion: string;
  /** For the usage report kuriko-web sends (release.ts, usageReportId). Missing in configs from before it. */
  reportId?: string;
}

export const IDP_SECRET = "kuriko-idp-client-secret";
export const KMS = { ring: "kuriko", key: "user-tokens" };
export const DEFAULT_REGION = "europe-west2";

/**
 * Services Kuriko needs, plus the two Terraform itself relies on. Kuriko's provisioner turns these
 * on in its own project too, since its worker's calls count against it.
 */
export const APIS = [
  "serviceusage.googleapis.com",
  "compute.googleapis.com",
  "dns.googleapis.com",
  "cloudresourcemanager.googleapis.com",
  "run.googleapis.com",
  "sqladmin.googleapis.com",
  "secretmanager.googleapis.com",
  "cloudkms.googleapis.com",
  "artifactregistry.googleapis.com",
  "iam.googleapis.com",
  "cloudidentity.googleapis.com",
  "storage.googleapis.com",
  "cloudbuild.googleapis.com",
  "pubsub.googleapis.com",
];

/** Resources that must exist before images can be pushed and before Groups Reader can be granted. */
export const BOOTSTRAP = [
  "module.kuriko.google_project_service.apis",
  "module.kuriko.google_artifact_registry_repository.kuriko",
  "module.kuriko.google_service_account.gateway",
  "module.kuriko.google_service_account.web",
  "module.kuriko.google_service_account.tools",
];

const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
export const isProjectId = (s: string) => PROJECT_ID.test(s);
export const isRegion = (s: string) => /^[a-z]+-[a-z]+\d+$/.test(s);
export const isClientId = (s: string) => /^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(s);
/** Okta, Entra and other providers' client IDs: no spaces or quotes, at most 200 characters. */
export const isOidcClientId = (s: string) => /^[A-Za-z0-9._~:\/-]{6,200}$/.test(s);
/** An OIDC issuer: https, no query or fragment (its discovery document is under it). */
export function isIssuer(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === "https:" && !u.search && !u.hash && !u.username && !u.password;
  } catch {
    return false;
  }
}
export const isEmail = (s: string) => /^[^\s@'"\\]+@[^\s@'"\\]+\.[^\s@'"\\]+$/.test(s);

/** The first of kuriko, kuriko-1, kuriko-2, … not already taken. */
export function freeInstanceName(taken: Iterable<string>): string {
  const used = new Set(taken);
  for (let i = 0; ; i++) {
    const name = i === 0 ? "kuriko" : `kuriko-${i}`;
    if (!used.has(name)) return name;
  }
}

/** kuriko → kuriko-1 → kuriko-2 … */
export function nextInstanceName(name: string): string {
  const m = /^(.*?)-(\d+)$/.exec(name);
  return m ? `${m[1]}-${Number(m[2]) + 1}` : `${name}-1`;
}

/**
 * Cloud SQL refuses a name that's in use, or that belonged to an instance deleted in the last week
 * (it doesn't list those, so the only way to find out is to try).
 */
export function instanceNameTaken(output: string): boolean {
  return /(failed to create instance|google_sql_database_instance)[\s\S]{0,400}(instanceAlreadyExists|already exists|reuse the name)/i.test(output);
}

/**
 * A new project, or an API enabled moments ago, can refuse calls for a minute or two while Google
 * spreads the change. Those errors are worth waiting out; anything else isn't.
 */
export function stillPropagating(output: string): boolean {
  return /IAM_PERMISSION_DENIED|SERVICE_DISABLED|has not been used in project|it is disabled|API .* not enabled|Permission '.*' denied/i.test(output);
}

export const urls = (a: Pick<Answers, "project" | "region">, projectNumber: string) => {
  const web = `https://kuriko-web-${projectNumber}.${a.region}.run.app`;
  return {
    web,
    mcp: `https://kuriko-gateway-${projectNumber}.${a.region}.run.app/mcp`,
    redirect: `${web}/api/auth/sso/callback/idp`,
    newClient: `https://console.cloud.google.com/auth/clients/create?project=${a.project}`,
    registry: `${a.region}-docker.pkg.dev/${a.project}/kuriko`,
    webServiceAccount: `kuriko-web@${a.project}.iam.gserviceaccount.com`,
  };
};

const q = (s: string) => JSON.stringify(s); // HCL strings use the same escaping as JSON

/**
 * The install's Terraform root. It holds no secrets: those stay in Secret Manager. `release` keeps
 * the install's pull-through registry; `fromRelease` says whether its images come from there (a
 * development build of a release install keeps the registry but runs images built from source).
 */
export function renderMain(a: Answers, moduleSource: string, stateBucket: string, release: ReleaseImages | null = null, fromRelease = !!release): string {
  const repo = release && fromRelease
    ? `${a.region}-docker.pkg.dev/${a.project}/kuriko-releases/${release.owner}`
    : `${a.region}-docker.pkg.dev/${a.project}/kuriko`;
  const idp = idpConfig(a);
  return `# Kuriko install for ${a.domain}${a.managed ? ` (${a.managed.name}, run by Kuriko)` : ""}, written by \`kuriko ${a.managed ? "managed" : "install"}\`. Holds no secrets.
terraform {
  backend "gcs" {
    bucket = ${q(stateBucket)}
    prefix = "kuriko"
  }
}

variable "version_tag" { type = string }
variable "idp_client_id" { type = string }
variable "db_instance_name" { type = string }${release ? `
variable "release_token_version" { type = string }` : ""}${release?.reportId ? `
# What kuriko-web sends its daily usage report with (docs/telemetry.md). Not a secret that opens
# anything: it can send reports, and can't pull images or be turned back into the access key.
variable "release_report_id" { type = string }` : ""}
# The owner database user's password, passed in by kuriko install and upgrade from Secret Manager
# (kuriko-database-url) for each run. Write-only: never in this folder or Terraform state.
variable "db_password" {
  type      = string
  sensitive = true
  ephemeral = true
  default   = null
}
# Only \`kuriko destroy\` turns this off, for the one apply just before it deletes everything.
variable "deletion_protection" {
  type    = bool
  default = true
}

locals {
  repo = ${q(repo)}
}

module "kuriko" {
  source              = ${q(moduleSource)}
  project_id          = ${q(a.project)}
  region              = ${q(a.region)}
  db_instance_name    = var.db_instance_name
  deletion_protection = var.deletion_protection
  db_password         = var.db_password
  # Bumped when kuriko upgrade gives the database user a new password.
  db_password_version = ${a.dbPasswordVersion ?? 1}
  images = {
    gateway = "\${local.repo}/gateway:\${var.version_tag}"
    web     = "\${local.repo}/web:\${var.version_tag}"
    migrate = "\${local.repo}/web-migrate:\${var.version_tag}"
  }
  idp = {
    issuer        = ${q(idp.issuer)}
    client_id     = var.idp_client_id
    domain        = ${q(idp.domain)}
    groups_source = ${q(idp.groupsSource)}${idp.groupsClaim ? `
    groups_claim  = ${q(idp.groupsClaim)}` : ""}
  }
  # Each tool's own address. Only ever added to: \`kuriko upgrade\` tops up the free ones.
  tool_address_tags = [${(a.toolAddressTags ?? []).map(q).join(", ")}]${release ? `
  release_registry = {
    upstream          = ${q(release.upstream)}
    username          = ${q(release.username)}
    token_secret_name = ${q(release.tokenSecret)}
    token_version     = var.release_token_version${release.reportId ? `
    report_id         = var.release_report_id` : ""}
  }` : ""}
}

output "web_url" { value = module.kuriko.web_url }
output "mcp_url" { value = module.kuriko.mcp_url }
output "idp_redirect_uri" { value = module.kuriko.idp_redirect_uri }
output "web_service_account" { value = module.kuriko.web_service_account }
output "migrate_job" { value = module.kuriko.migrate_job }
output "gateway_member" { value = module.kuriko.gateway_member }
`;
}

export function renderTfvars(a: Answers, versionTag: string, release: ReleaseImages | null = null): string {
  return [
    `version_tag      = ${q(versionTag)}`,
    `idp_client_id    = ${q(a.idpClientId ?? "")}`,
    `db_instance_name = ${q(a.dbInstanceName)}`,
    ...(release ? [`release_token_version = ${q(release.tokenVersion)}`] : []),
    ...(release?.reportId ? [`release_report_id = ${q(release.reportId)}`] : []),
    "",
  ].join("\n");
}

export const DB_INSTANCE = "module.kuriko.google_sql_database_instance.kuriko";
/**
 * Both ends of every `moved` block in the module. Terraform refuses a targeted plan (an upgrade's
 * migrate-job-only step) while state holds a moved instance outside the targets, so that step targets
 * these too. Only the moved instance itself (database_url["migrate"]), never its whole old resource:
 * that would also remove the old services' reads before the switch. A test keeps this in step.
 */
export const MOVED_TARGETS = [
  'module.kuriko.google_secret_manager_secret_iam_member.database_url["migrate"]',
  "module.kuriko.google_secret_manager_secret_iam_member.migrate_database_url",
];

/** The owner database user, whose password the CLI rotates after an upgrade's switch. */
export const SQL_USER = "module.kuriko.google_sql_user.kuriko";

/**
 * Adopts what an earlier run or install left in the project: the KMS key ring and key (GCP never
 * deletes them), and a database instance whose creation was interrupted before Terraform recorded it.
 */
/** Kuriko's service accounts: the module's resource name -> account ID. */
export const SERVICE_ACCOUNTS = { gateway: "kuriko-gateway", web: "kuriko-web", migrate: "kuriko-migrate", builder: "kuriko-builder", tools: "kuriko-tools", events: "kuriko-events" } as const;
export type ServiceAccountKey = keyof typeof SERVICE_ACCOUNTS;

export function renderImports(
  a: Pick<Answers, "project" | "region">,
  has: { ring?: boolean; key?: boolean; sqlInstance?: string; accounts?: ServiceAccountKey[] },
): string {
  const ring = `projects/${a.project}/locations/${a.region}/keyRings/${KMS.ring}`;
  const blocks = [
    "# Written by `kuriko install`: things already in the project that this install takes over.",
    ...(has.ring ? [`import {\n  to = module.kuriko.google_kms_key_ring.kuriko\n  id = ${q(ring)}\n}`] : []),
    ...(has.key ? [`import {\n  to = module.kuriko.google_kms_crypto_key.user_tokens\n  id = ${q(`${ring}/cryptoKeys/${KMS.key}`)}\n}`] : []),
    ...(has.sqlInstance ? [`import {\n  to = ${DB_INSTANCE}\n  id = ${q(`projects/${a.project}/instances/${has.sqlInstance}`)}\n}`] : []),
    ...(has.accounts ?? []).map(
      (k) => `import {\n  to = module.kuriko.google_service_account.${k}\n  id = ${q(`projects/${a.project}/serviceAccounts/${SERVICE_ACCOUNTS[k]}@${a.project}.iam.gserviceaccount.com`)}\n}`,
    ),
  ];
  return blocks.join("\n\n") + "\n";
}

export interface PlanJson {
  resource_changes?: { address: string; type: string; change: { actions: string[] } }[];
}

export type Change = { address: string; action: "create" | "update" | "replace" | "delete" };

/** What a plan would actually do, resource by resource (no-ops and reads left out). */
export function planChanges(plan: PlanJson): Change[] {
  const out: Change[] = [];
  for (const rc of plan.resource_changes ?? []) {
    const a = rc.change.actions;
    const action = a.includes("delete") && a.includes("create") ? "replace" : a[0] === "create" || a[0] === "update" || a[0] === "delete" ? a[0] : null;
    if (action) out.push({ address: rc.address.replace(/^module\.kuriko\./, ""), action });
  }
  return out;
}

/**
 * Grants a newer version no longer makes. Removing one only takes access away, so upgrades may do it.
 * The gateway used to read any kuriko-connector-* secret; now policy.yaml grants each secret.
 */
/** The old project-wide secret access, replaced by a grant on each secret policy.yaml names. */
export const RETIRED_SECRET_GRANT = "module.kuriko.google_project_iam_member.gateway_connector_secrets";
const NO_OWN_IMAGE = "the gateway no longer changes its own service, so it needn't read its image";
/** Grants an earlier version made and this one doesn't, which an upgrade may remove: address -> why. */
export const RETIRED_GRANTS = new Map([
  [RETIRED_SECRET_GRANT, "old project-wide secret access; policy.yaml grants each secret instead"],
  ["module.kuriko.google_artifact_registry_repository_iam_member.gateway_reads_kuriko", NO_OWN_IMAGE],
  ["module.kuriko.google_artifact_registry_repository_iam_member.gateway_reads_releases[0]", NO_OWN_IMAGE],
  ["module.kuriko.google_project_iam_member.gateway_run", "Cloud Run on the whole project; gateway_tool_runner grants only what running tools needs"],
  ["module.kuriko.google_project_iam_member.gateway_runs_tools", "a condition on resource names that Cloud Run refused even for tools; gateway_tool_runner lists what running tools needs"],
  [
    'module.kuriko.google_secret_manager_secret_iam_member.database_url["gateway"]',
    "the owner's database access; the gateway signs in as its own role, which can't reach kuriko-web's sign-ins",
  ],
  [
    'module.kuriko.google_secret_manager_secret_iam_member.database_url["web"]',
    "the owner's database access; kuriko-web signs in as its own role, and only the migrate job (kuriko-migrate) as the owner",
  ],
  [
    'module.kuriko.google_secret_manager_secret_iam_member.gateway_database_url["web"]',
    "the migrate job sets the gateway's password now, as kuriko-migrate",
  ],
]);

/** Anything a plan would delete or replace. Kuriko never does that on its own, so any of these stops it. */
/**
 * Deletes in the Azure module that are safe to make: Terraform forgetting the gateway's finished
 * switch-off of its previous revision, a time_sleep (a wait between steps, not a resource) made again,
 * and the gateway's access to a data source's secret that policy.yaml no longer names, which only
 * takes access away (the secret itself is kept). On AWS, an ECS task definition replaced: each change is
 * a new revision, and the old one is only deregistered (tasks running on it keep running until their
 * service moves them to the new one), and the image copy's run made again.
 */
export const harmlessDelete = (address: string, actions: readonly string[]) =>
  (/^module\.kuriko\.(azapi_resource_action\.gateway_deactivate_previous|azurerm_role_assignment\.gateway_data_sources)\[/.test(address) && actions.length === 1) ||
  /^module\.kuriko\.time_sleep\.[a-z_]+$/.test(address) ||
  (/^module\.kuriko\.aws_ecs_task_definition\.apps\["[a-z]+"\]$/.test(address) && actions.includes("create")) ||
  // The image copy's run: replaced (run again) whenever the release changes. It's a record, not a resource.
  (/^module\.kuriko\.terraform_data\.copy\[0\]$/.test(address) && actions.includes("create"));

export function planDeletes(plan: PlanJson): string[] {
  return (plan.resource_changes ?? [])
    .filter((rc) => rc.change.actions.includes("delete") && !(RETIRED_GRANTS.has(rc.address) && rc.change.actions.length === 1) && !harmlessDelete(rc.address, rc.change.actions))
    .map((rc) => rc.address);
}

/** Words that suggest a group runs infrastructure (admins) or builds things (builders). */
const HINTS = {
  admins: ["platform", "infra", "sre", "devops", "it", "ops", "security", "secops", "admin", "admins", "cloud", "engineering-leads"],
  builders: ["eng", "engineering", "engineers", "dev", "developers", "product", "builders", "ops", "operations", "data", "analytics", "tech"],
} as const;

/**
 * The groups most likely meant for a role, best first: a group whose name has one of the role's words
 * as a whole word, earlier words ranking higher. At most `n`.
 */
export function suggestGroups<G extends { email: string; name: string }>(groups: readonly G[], role: keyof typeof HINTS, n = 6): G[] {
  const words = HINTS[role];
  const score = (g: G) => {
    const parts = `${g.email.split("@")[0]} ${g.name}`.toLowerCase().split(/[^a-z0-9]+/);
    const i = words.findIndex((w) => parts.includes(w));
    return i < 0 ? Infinity : i;
  };
  return groups
    .map((g) => ({ g, s: score(g) }))
    .filter((x) => x.s !== Infinity)
    .sort((a, b) => a.s - b.s || a.g.email.localeCompare(b.g.email))
    .slice(0, n)
    .map((x) => x.g);
}

/** Groups whose email or name contains the text, for typing part of a group to find it. */
export const matchGroups = <G extends { email: string; name: string }>(groups: readonly G[], text: string) => {
  const t = text.trim().toLowerCase();
  return groups.filter((g) => g.email.includes(t) || g.name.toLowerCase().includes(t));
};
