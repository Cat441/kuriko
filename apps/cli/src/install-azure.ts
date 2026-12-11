// kuriko install, in the company's own Azure subscription, signing in with its Entra ID. The steps the
// Terraform-only guide (infra/terraform/azure/README.md) has a person do by hand, done here: the
// resource groups, Kuriko's vault and Terraform state; Kuriko's secrets and access key; the Entra
// sign-in app and the two groups; then the module, the database, the tools' pull token and the first
// policy. Nothing is made before the plan is shown and accepted. Safe to run again: it picks up where
// it stopped.
import { mkdirSync, writeFileSync } from "node:fs";
import { readIfExists } from "./files.ts";
import { join } from "node:path";
import { DEFAULT_CLIENTS } from "@kuriko/access";
import { IDP_SECRET, azureNames, entraIssuer, isAzureName, readDataSourceSecrets, renderAzureMain, renderAzureTfvars, type Answers, type AzureAnswers, type AzureRelease } from "./config.ts";
import * as azure from "./azure.ts";
import { CommandError, has, run, runJson } from "./exec.ts";
import { offerCommit } from "./gitops.ts";
import { chooseClients, connectLines, askUntil } from "./install.ts";
import { installWhere } from "./jobs.ts";
import { POLICY_FILE, applyInitialPolicy } from "./policy.ts";
import { RELEASE, RELEASE_REGISTRY, RELEASE_TOKEN_SECRET, isRelease, prepareModule } from "./release.ts";
import { ensureAzureSecrets } from "./secrets.ts";
import { useDbPassword } from "./azure-secrets.ts";
export { useDbPassword };
import { applySettled, ensureAccessKey, job, requireTerraform, save, type KeyStore } from "./steps.ts";
import { shortPath } from "./installs.ts";
import { ask, askSecret, bold, choose, confirm, dim, done, manual, say, select, spinning, step, warn } from "./ui.ts";

export type AzureInstall = Answers & { azure: AzureAnswers };

/** Places to suggest; any Azure region with Container Apps and PostgreSQL flexible servers works. */
const LOCATIONS = ["uksouth", "westeurope", "northeurope", "swedencentral", "eastus", "eastus2", "westus2", "centralus", "australiaeast", "southeastasia"];
/** How many tools an install can hold at first. kuriko upgrade raises it. */
const TOOL_ADDRESSES = 200;

/** Continues an Azure install from its answers, or starts one (no answers yet) in the installs folder. */
export async function installAzure(installs: string, dir: string | null, existing: Answers | null) {
  await checkAzureMachine();
  const current = await azure.currentSubscription();
  done(`Signed in to Azure ${dim(`(${current.name})`)}`);
  const version = await releaseVersion();

  let a: AzureInstall;
  if (existing) {
    a = existing as AzureInstall;
    step(`Continuing the install ${a.project}`);
    requireTenant(current, a.azure.subscription, a.azure.tenant);
    done(`Subscription ${a.azure.subscription} ${dim(`(${shortPath(dir!)})`)}`);
  } else {
    const fresh = await askWhere(current);
    if (!fresh) return;
    a = fresh;
    dir = join(installs, a.project);
    mkdirSync(dir, { recursive: true });
    save(dir, a);
  }
  await provisionAzure(dir!, a, version);
}

async function checkAzureMachine() {
  step("Checking this machine");
  if (!(await has("az", "--version"))) throw new Error("The Azure CLI (az) isn't installed: https://learn.microsoft.com/cli/azure/install-azure-cli");
  if (!(await has("terraform", "-version"))) throw new Error("terraform isn't installed (it creates the cloud resources: https://developer.hashicorp.com/terraform/install).");
  await requireTerraform();
  await azure.requireSignIn();
}

/**
 * The release whose images the install runs: this CLI's own. From a checkout, which published release
 * to use: Azure copies Kuriko's published images, so a checkout can't install its own code there.
 */
export async function releaseVersion(): Promise<string> {
  if (RELEASE) return RELEASE.version;
  say(dim("\n  This is a development build. On Azure, Kuriko runs a published release's images, copied into the install."));
  return askUntil("Which release's images?", process.env.KURIKO_AZURE_RELEASE, (v) => isRelease(v) || /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(v), "A release version, like 0.19.0.");
}

/** Entra and Microsoft Graph calls go to the tenant az is using, so it must be the subscription's. */
export function requireTenant(current: azure.Subscription, subscription: string, tenant: string) {
  if (current.tenantId !== tenant)
    throw new Error(
      `az is using a subscription in another Entra tenant (${current.name}). Kuriko's sign-in app and groups go in the subscription's own tenant, so switch first:\n` +
        `  az account set --subscription ${subscription}`,
    );
}

/** The questions, then the plan. Returns the answers once the admin says start, or null. */
async function askWhere(current: azure.Subscription): Promise<AzureInstall | null> {
  step("Your Azure subscription");
  const subs = await spinning("Finding your subscriptions", () => azure.subscriptions());
  if (!subs.length) throw new Error("az can't see any enabled subscription. Check you're signed in to the right account: az login");
  const sub = await choose("Subscription:", [...subs].sort((x, y) => Number(y.id === current.id) - Number(x.id === current.id)).map((s) => ({ label: s.name, value: s, hint: s.id })));
  requireTenant(current, sub.id, sub.tenantId);
  say(dim("  Kuriko gets two resource groups of its own (one for tools), so its permissions don't mix with anything else."));
  const location = await select("Region:", [...LOCATIONS.map((l) => ({ label: l, value: l })), { label: "Another region", value: "" }]);
  const region = location || (await askUntil("Region name (as az account list-locations names it):", undefined, (s) => /^[a-z0-9]{3,30}$/.test(s), "Lowercase letters and digits, like uksouth."));

  const domains = await spinning("Reading your tenant's domains", () => azure.tenantDomains());
  const domain = domains.length > 1 ? await choose("Which email domain do your people sign in with?", domains.map((d) => ({ label: d, value: d }))) : domains[0];
  if (!domain) throw new Error("Your Entra tenant has no verified domain, so there's no company email to let in.");

  let name = "";
  for (;;) {
    const suggested = domain.split(".")[0]!.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/^[0-9]+/, "").slice(0, 11);
    name = await askUntil("A short name for this install (it names Kuriko's registries, storage and database):", isAzureName(suggested) ? suggested : undefined, isAzureName, "3 to 11 lowercase letters and digits, starting with a letter.");
    const n = azureNames(name);
    const taken = await spinning("Checking the names are free across Azure", () =>
      azure.takenNames(sub.id, { registries: n.registries, storage: [n.storage, n.stateAccount], vault: n.vault, dbServer: n.dbServer }),
    );
    if (!taken.length) break;
    warn(`${taken.join(", ")} ${taken.length === 1 ? "is" : "are"} taken somewhere in Azure (a vault deleted in the last 90 days keeps its name). Pick another short name.`);
  }
  const n = azureNames(name);
  const me = await azure.signedInUser();

  step("The plan");
  const row = (k: string, v: string) => say(`  ${dim(k.padEnd(10))}${v}`);
  row("Runs in", `Azure · ${bold(sub.name)} · ${region}`);
  row("Groups", `${n.resourceGroup} (Kuriko), ${n.toolsResourceGroup} (tools)`);
  row("Sign-in", `Microsoft Entra ID · people at ${bold(domain)}`);
  row("Admins", "an Entra group you choose next, or a new kuriko-admins");
  row("Cost", "about $40–60 a month: the database, two image registries, and the web app and gateway kept running");
  say("");
  if (!(await confirm("Start?", true))) {
    say("Nothing was created.");
    return null;
  }
  return {
    host: "azure",
    sso: "oidc",
    idp: { provider: "entra", issuer: entraIssuer(sub.tenantId), groupsClaim: "groups" },
    project: name,
    region,
    domain,
    adminEmail: me.mail ?? me.upn,
    adminsGroup: "",
    buildersGroup: "",
    dbInstanceName: n.dbServer,
    azure: { subscription: sub.id, tenant: sub.tenantId, resourceGroup: n.resourceGroup, toolsResourceGroup: n.toolsResourceGroup, vault: n.vault, stateAccount: n.stateAccount, toolAddressCount: TOOL_ADDRESSES },
  };
}

/** Everything after the answers. Each step checks what's there first, so a run that stopped carries on. */
async function provisionAzure(dir: string, a: AzureInstall, version: string) {
  const z = a.azure;
  const me = await azure.signedInUser();

  step("Turning on the Azure services Kuriko uses");
  await spinning("Registering resource providers", () => azure.registerProviders(z.subscription));
  done("Container Apps, networking, registries, Key Vault, managed identities, storage, PostgreSQL, monitoring");

  step("Kuriko's resource groups, vault and Terraform state");
  await spinning("Creating the resource groups", async () => {
    await azure.ensureResourceGroup(z.subscription, z.resourceGroup, a.region);
    await azure.ensureResourceGroup(z.subscription, z.toolsResourceGroup, a.region);
  });
  const vaultId = await spinning("Creating Kuriko's Key Vault", () => azure.ensureVault(z.subscription, z.resourceGroup, z.vault, a.region));
  // Whoever installs makes Kuriko's keys and secrets in it, as the Terraform-only guide says.
  for (const role of ["Key Vault Secrets Officer", "Key Vault Crypto Officer"]) await azure.grant(z.subscription, me.id, role, vaultId);
  done(`${z.vault} ${dim("(Azure RBAC permissions, purge protection on)")}`);
  await spinning("Creating the storage for Terraform's state", () => azure.ensureStateStorage(z.subscription, z.resourceGroup, z.stateAccount, a.region, me.id));
  done(`${z.stateAccount}/tfstate ${dim("(private, Entra sign-in only, versioned)")}`);

  step(`Kuriko ${version}`);
  const { reportId } = await ensureAccessKey(a, version, vaultKeys(a));
  save(dir, a);
  const made = await spinning("Kuriko's own secrets (database sign-ins, auth secret)", () => ensureAzureSecrets({ subscription: z.subscription, vault: z.vault, dbServer: a.dbInstanceName }));
  done(`Kuriko's secrets ${dim(made.made.length ? `(made ${made.made.join(", ")})` : "(already there)")}`);

  await signIn(dir, a);
  await people(dir, a, me);
  if (!a.clients) {
    a.clients = await chooseClients(dir);
    save(dir, a);
  }

  step("Creating Kuriko");
  const release = azureRelease(reportId);
  writeAzureConfig(dir, a, version, release);
  await useDbPassword(a);
  await spinning("Preparing Terraform", () => run("terraform", ["init", "-input=false", "-reconfigure"], { cwd: dir }));
  say(dim("  About 15–20 minutes, mostly the database. Kuriko's images are copied in from its registry meanwhile."));
  await spinning("Creating Kuriko's network, database, registries and apps", () => applySettled(dir, "install", null));
  const out = await outputs(dir);
  done(`Kuriko's apps ${dim(`(${out.web_url})`)}`);

  // Entra sends people back to the web app, whose address only exists now.
  if (z.signInApp) {
    await spinning("Giving the sign-in app Kuriko's address", () => azure.setRedirectUri(z.signInApp!, out.idp_redirect_uri));
    done("Sign-in app sends people back to Kuriko");
  } else {
    manual("Kuriko's address, in your sign-in app", [`In Entra admin center → App registrations → your Kuriko app → Authentication, add a Web redirect URI:`, `  ${bold(out.idp_redirect_uri)}`]);
    await ask("   Press Enter when you've added it.");
  }
  await ensurePullToken(a, out);

  step("Setting up Kuriko's database");
  await job(installWhere(a), "kuriko-migrate", undefined, "Database schema");
  await applyInitialPolicy(a, dir);
  finish(dir, a, out, version);
  await offerCommit([dir], `Install ${a.project} in Azure (Kuriko ${version})`);
}

/** Where an Azure install keeps its Kuriko access key: its Key Vault. */
export function vaultKeys(a: AzureInstall): KeyStore {
  const z = a.azure;
  return {
    name: "Key Vault",
    readers: "only this install's Terraform reads it, to copy Kuriko's images in",
    has: () => azure.whenGranted(() => azure.secretExists(z.vault, RELEASE_TOKEN_SECRET)),
    read: () => azure.readSecret(z.vault, RELEASE_TOKEN_SECRET),
    store: (key) => azure.whenGranted(() => azure.storeSecret(z.vault, RELEASE_TOKEN_SECRET, key)),
  };
}

export const azureRelease = (reportId: string | undefined): AzureRelease => ({
  registry: RELEASE_REGISTRY.host,
  repository: RELEASE_REGISTRY.owner,
  username: RELEASE_REGISTRY.username,
  ...(reportId ? { reportId } : {}),
});

/**
 * The install's Terraform root, from its answers, with this CLI's module vendored beside it. The
 * data_source_secrets already in main.tf are kept (someone may have added them by hand).
 */
export function writeAzureConfig(dir: string, a: AzureInstall, version: string, release: AzureRelease, migrateVersion?: string) {
  const main = join(dir, "main.tf");
  const before = readIfExists(main);
  const listed = before === null ? null : readDataSourceSecrets(before);
  if (listed && !a.azure.dataSourceSecrets) a.azure.dataSourceSecrets = listed;
  writeFileSync(main, renderAzureMain(a, prepareModule(dir, "azure"), release));
  writeFileSync(join(dir, "terraform.tfvars"), renderAzureTfvars(a, version, release, migrateVersion));
}

/** The tools' registry token's password, made once, straight into the vault. */
export async function ensurePullToken(a: AzureInstall, out: Pick<Outputs, "tool_pull_token">) {
  const pull = out.tool_pull_token;
  if (await azure.toolPullTokenSet(pull.vault, pull.secret)) return;
  await spinning("Giving the tools' registry token a password", () => azure.storeToolPullToken(a.azure.subscription, pull.registry, pull.token, pull.vault, pull.secret));
  done(`Tools' pull token ${dim(`(its password went straight into ${pull.vault})`)}`);
}

export interface Outputs {
  web_url: string;
  mcp_url: string;
  idp_redirect_uri: string;
  tool_pull_token: { registry: string; token: string; secret: string; vault: string };
}
export async function outputs(dir: string): Promise<Outputs> {
  const raw = await runJson<Record<string, { value: unknown }>>("terraform", ["output", "-json"], { cwd: dir });
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v.value])) as unknown as Outputs;
}

/**
 * The Entra sign-in app: made here, with its client secret going straight into the vault. Without
 * permission to register apps, the admin registers it by hand and this checks it.
 */
async function signIn(dir: string, a: AzureInstall) {
  const z = a.azure;
  step("Sign-in with Microsoft Entra ID");
  if (a.idpClientId && z.signInApp && !(await azure.signInAppId(z.signInApp))) {
    warn("The sign-in app this install made earlier is gone. Making a new one.");
    delete a.idpClientId;
    z.signInApp = undefined;
  }
  if (!a.idpClientId) {
    try {
      const app = await spinning("Registering Kuriko's sign-in app", () => azure.createSignInApp(`Kuriko (${a.project})`));
      a.idpClientId = app.appId;
      z.signInApp = app.id;
      save(dir, a);
    } catch (e) {
      if (!(e instanceof CommandError && /Authorization_RequestDenied|Insufficient privileges|Forbidden/i.test(e.stderr))) throw e;
      warn("Your account can't register apps in Entra, so it's done by hand (or by someone who can).");
      a.idpClientId = await registerByHand();
      z.signInApp = null;
      save(dir, a);
    }
  }
  if (!(await azure.whenGranted(() => azure.secretExists(z.vault, IDP_SECRET)))) {
    if (z.signInApp) await spinning("Making its client secret, straight into the vault", () => azure.storeSignInSecret(a.idpClientId!, z.vault, IDP_SECRET));
    else {
      const secret = (await askSecret("   The app's client secret value (hidden as you type or paste):")).trim();
      if (!secret) throw new Error("No client secret given. Run kuriko install again to carry on.");
      await azure.whenGranted(() => azure.storeSecret(z.vault, IDP_SECRET, secret));
    }
  }
  done(`Sign-in app ${a.idpClientId} ${dim(`(its secret is in ${z.vault} as ${IDP_SECRET})`)}`);
}

async function registerByHand(): Promise<string> {
  manual("Register Kuriko's sign-in app (Entra admin center → App registrations → New registration)", [
    "Name: Kuriko. Supported account types: this organizational directory only. No redirect URI yet: it's added at the end.",
    "Then, in the app:",
    "  Token configuration → Add optional claim → ID → email",
    "  Token configuration → Add groups claim → Security groups",
    "  Certificates & secrets → New client secret: keep its value for the next question (it goes straight into Key Vault)",
  ]);
  return askUntil("   The app's Application (client) ID:", undefined, azure.isSubscriptionId, "A GUID, from the app's Overview page.");
}

/** The admins and builders groups: existing Entra security groups, or new kuriko-* ones. The installer joins admins. */
async function people(dir: string, a: AzureInstall, me: { id: string; upn: string; mail: string | null }) {
  const z = a.azure;
  if (a.groupsChosen) return;
  step("Choosing who runs Kuriko");
  say(dim("  Kuriko's admins manage access and see the audit log; builders make tools. Everyone else at your company"));
  say(dim("  who can sign in uses the tools shared with them. policy.yaml names these groups; change them there later."));
  const groups = await spinning("Reading your security groups", () => azure.securityGroups());
  const pick = async (role: string, fresh: string) => {
    const existing = groups.find((g) => g.displayName === fresh);
    const choice = await select(`Which group are Kuriko's ${role}?`, [
      existing ? { label: `${fresh} (exists)`, value: existing, hint: existing.id } : { label: `Create ${fresh}`, value: null, hint: "recommended" },
      ...groups.filter((g) => g !== existing).slice(0, 30).map((g) => ({ label: g.displayName, value: g as azure.EntraGroup | null, hint: g.id })),
    ]);
    return choice ?? (await spinning(`Creating ${fresh}`, () => azure.createGroup(fresh)));
  };
  const admins = await pick("admins", "kuriko-admins");
  const builders = await pick("builders", "kuriko-builders");
  await spinning(`Adding you to ${admins.displayName}`, () => azure.addToGroup(admins.id, me.id));
  Object.assign(a, { adminsGroup: admins.id, buildersGroup: builders.id, groupsChosen: true });
  Object.assign(z, { adminsName: admins.displayName, buildersName: builders.displayName });
  save(dir, a);
  done(`Admins: ${admins.displayName}; builders: ${builders.displayName}`);
  if (!signsInAt(me, a.domain))
    warn(`You're signed in to az as ${me.mail ?? me.upn}, which isn't an account at ${a.domain}: Kuriko only lets people at ${a.domain} in. Put your work account in ${admins.displayName} too.`);
}

/**
 * Whether someone can sign in to Kuriko as a person at `domain`. A guest's sign-in name ends in the
 * tenant's domain (alice_gmail.com#EXT#@acme.onmicrosoft.com), but they're not one of its people.
 */
export function signsInAt(me: { upn: string; mail: string | null }, domain: string): boolean {
  if (/#EXT#@/i.test(me.upn)) return false;
  return (me.mail ?? me.upn).split("@")[1]?.toLowerCase() === domain.toLowerCase();
}

function finish(dir: string, a: AzureInstall, out: Outputs, version: string) {
  say(`
${bold("Kuriko is installed.")}

  Sign in:      ${bold(out.web_url)}
  MCP server:   ${bold(out.mcp_url)}
${connectLines(a.clients ?? DEFAULT_CLIENTS, out.mcp_url)}

People sign in with their Entra accounts at ${a.domain}. To let someone build: add them to
${a.azure.buildersName ?? "the builders group"} and send them the MCP server address. New group members get their role
at their next sign-in.
Data sources, who may use them, and which AI apps can connect go in ${a.project}/${POLICY_FILE};
apply with kuriko policy apply.

Install config: ${shortPath(dir)} ${dim(`(Kuriko ${version}; no secrets in it; state is in ${a.azure.stateAccount})`)}`);
}
