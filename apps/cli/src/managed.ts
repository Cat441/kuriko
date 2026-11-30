// kuriko managed: Kuriko sets up and runs an install for a customer, in a Google Cloud project of
// Kuriko's own (one per customer, in Kuriko's folder for them). Run by Kuriko's operators, never by a
// customer. The same install as `kuriko install` (provision()), except:
//   - the project is Kuriko's, so the customer needs no Google Cloud at all;
//   - people sign in with the customer's IdP: Google Workspace, Okta, Entra or any OIDC provider;
//   - what the customer's IT does is written to a setup sheet (SETUP.md) to send them, and the
//     install waits (or stops, and picks up later) for what they send back.
// Upgrade, list, policy and destroy work on managed installs as on any other.
import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readIfExists, writeNew } from "./files.ts";
import { join } from "node:path";
import { DEFAULT_CLIENTS } from "@kuriko/access";
import { isEmail, isIssuer, isOidcClientId, urls, type Answers, type OidcIdp } from "./config.ts";
import { CommandError } from "./exec.ts";
import * as gcp from "./gcp.ts";
import { ensureUpToDate, offerCommit } from "./gitops.ts";
import { askUntil, checkGroupsReader, checkMachine, chooseRegion, connectLines, googleSignIn, provision, storeClientSecret, type Setup } from "./install.ts";
import { findInstallDir, installsRoot, listInstallDirs, shortPath } from "./installs.ts";
import {
  ISSUER_HINTS, MANAGED_SETTINGS, PROVIDER_NAMES, SETUP_SHEET, atDomains, customerSlug, isTokenGroup, managedProjectId, managedProjectName, parseDomains, parseManagedSettings, renderSetupSheet,
  type ManagedSettings,
} from "./managed-config.ts";
import { POLICY_FILE } from "./policy.ts";
import { ANSWERS, save } from "./steps.ts";
import { chooseInstallsFolder } from "./where.ts";
import { ask, bold, choose, confirm, dim, done, manual, say, select, spinning, step, warn } from "./ui.ts";

export async function managed(opts: { dir?: string; allowDirty?: boolean }) {
  say(`${bold("Kuriko managed")} ${dim("· for Kuriko's operators")}

This sets up Kuriko for a customer in a Google Cloud project of Kuriko's own, one per customer.
Their people sign in with their own provider; they need no Google Cloud. What their IT does is
written to a setup sheet to send them. If you're waiting on them, stop at any point (Ctrl-C) and
run this again: it picks up where it stopped.`);

  const root = installsRoot() ?? (await chooseInstallsFolder());
  await ensureUpToDate(root);
  let dir = opts.dir ? findInstallDir(opts.dir) : await pickManaged();
  let a: Answers | null = dir ? (JSON.parse(readFileSync(join(dir, ANSWERS), "utf8")) as Answers) : null;
  if (a && !a.managed) throw new Error(`${a.project} isn't a managed install (it's in the customer's own cloud): use kuriko install.`);

  await checkMachine();
  const operator = await gcp.account();
  if (!operator) throw new Error("gcloud isn't signed in. Run: gcloud auth login");
  await gcp.requireSignIn();
  done(`Signed in to Google Cloud as ${operator}`);

  let number: string;
  if (a) {
    step(`Continuing ${a.managed!.name} (${a.project})`);
    const p = await gcp.project(a.project);
    if (!p || p.state !== "ACTIVE") throw new Error(`Project ${a.project} isn't available (deleted, or ${operator} can't see it).`);
    number = p.number;
    done(`Project ${a.project} ${dim(`(${shortPath(dir!)})`)}`);
  } else {
    const settings = await managedSettings(root);
    a = await askCustomer(operator);

    step("The plan");
    const row = (k: string, v: string) => say(`  ${dim(k.padEnd(10))}${v}`);
    row("Customer", `${bold(a.managed!.name)} · ${a.managed!.contact}`);
    row("Runs in", `Kuriko's Google Cloud · new project ${bold(a.project)} in folder ${settings.folder} · ${a.region}`);
    row("Sign-in", `${PROVIDER_NAMES[a.sso === "oidc" ? a.idp!.provider : "google-workspace"]} · people at ${bold(a.domain.split(",").join(", "))}`);
    row("Admins", `${a.adminsGroup} ${dim(`(first admin ${a.adminEmail})`)}`);
    row("Builders", a.buildersGroup);
    row("Cost", "about $10–15 a month, almost all of it the database");
    say("");
    if (!(await confirm("Start?", true))) {
      say("Nothing was created.");
      return;
    }

    for (;;) {
      try {
        await spinning(`Creating project ${a.project}`, () => gcp.createManagedProject(a!.project, settings.folder, managedProjectName(a!.managed!.name), customerSlug(a!.managed!.name)));
        break;
      } catch (e) {
        if (!(e instanceof CommandError && /already (in use|exists)/i.test(e.stderr))) throw e;
        a.project = managedProjectId(customerSlug(a.managed!.name), randomInt(10000));
      }
    }
    done(`Created project ${a.project}`);
    try {
      await spinning("Linking billing", () => gcp.linkBilling(a!.project, settings.billing));
    } catch (e) {
      if (!gcp.isBillingQuota(e)) throw e;
      throw new Error(
        `Billing account ${settings.billing} is at Google's limit of linked projects, so ${a.project} has no billing yet.\n` +
          `  Ask Google for more (https://support.google.com/code/contact/billing_quota_increase), then run\n` +
          `  kuriko managed --dir ${a.project}`,
      );
    }
    done("Billing linked");
    number = (await gcp.project(a.project))!.number;
    dir = join(root, a.project);
    mkdirSync(dir, { recursive: true });
    save(dir, a);
  }
  await provision(dir!, a, number, { allowDirty: opts.allowDirty }, MANAGED);
}

/** Managed installs to continue, or null for a new customer. */
async function pickManaged(): Promise<string | null> {
  const dirs = listInstallDirs().filter((d) => existsSync(join(d, ANSWERS)));
  const mine = dirs.flatMap((d) => {
    const a = JSON.parse(readFileSync(join(d, ANSWERS), "utf8")) as Answers;
    return a.managed ? [{ d, a }] : [];
  });
  if (!mine.length) return null;
  return select("A new customer, or continue one?", [
    { label: "A new customer", value: null as string | null },
    ...mine.map(({ d, a }) => ({ label: `Continue ${a.managed!.name}`, value: d as string | null, hint: `${a.project} · ${a.region}` })),
  ]);
}

/** Where customer projects go: managed.json at the top of the installs repo, asked for once. */
async function managedSettings(root: string): Promise<ManagedSettings> {
  const file = join(root, MANAGED_SETTINGS);
  const saved = readIfExists(file);
  if (saved !== null) {
    const s = parseManagedSettings(saved);
    done(`Customer projects go in folder ${s.folder}, billed to ${s.billing} ${dim(`(${MANAGED_SETTINGS})`)}`);
    return s;
  }
  step("Where customer projects go (asked once, kept in managed.json)");
  const orgs = await spinning("Finding Kuriko's organization", () => gcp.organizations());
  if (!orgs.length) throw new Error("This account can't see any Google Cloud organization. Managed installs live in Kuriko's.");
  const org = await choose("Organization:", orgs.map((o) => ({ label: o.name, value: o, hint: o.id })));
  const folders = await spinning("Finding its folders", () => gcp.folders(org.id));
  if (!folders.length)
    throw new Error(`${org.name} has no folders. Create one for customer installs (say "Managed installs") at https://console.cloud.google.com/cloud-resource-manager, then run this again.`);
  const folder = await choose("Folder for customer projects:", folders.map((f) => ({ label: f.name, value: f, hint: f.id })));
  const accounts = await spinning("Finding billing accounts", () => gcp.billingAccounts());
  if (!accounts.length) throw new Error("No open billing account. Create one at https://console.cloud.google.com/billing, then run this again.");
  const billing = await choose("Billing account for customer projects:", accounts.map((b) => ({ label: b.name, value: b, hint: b.id })));
  const s: ManagedSettings = { org: org.id, folder: folder.id, billing: billing.id };
  // Not over one saved while this asked (another kuriko managed, or a git pull).
  if (!writeNew(file, JSON.stringify(s, null, 2) + "\n")) throw new Error(`${MANAGED_SETTINGS} was saved by something else while this asked. Run this again to use it.`);
  done(`Saved ${MANAGED_SETTINGS}`);
  await offerCommit([file], "Where managed installs go");
  return s;
}

/** Who the customer is and how their people sign in. Nothing is created. */
async function askCustomer(operator: string): Promise<Answers> {
  step("The customer");
  const name = (await askUntil("Customer name (as they say it):", undefined, (s) => customerSlug(s).length >= 2 && s.length <= 60, "2–60 characters, with some letters.")).trim();
  const contact = (await askUntil("Their contact's email (gets the setup sheet):", undefined, isEmail, "An email address.")).toLowerCase();
  let domains: string[] | null = null;
  for (;;) {
    domains = parseDomains(await ask("Their email domain(s), comma-separated (only these can sign in):", contact.split("@")[1]));
    if (domains) break;
    say("  Like acme.com, or acme.com, acme.co.uk.");
  }
  const sso = await select<"google-workspace" | OidcIdp["provider"]>("Where do their people sign in?", [
    { label: "Google Workspace", value: "google-workspace" },
    { label: "Okta", value: "okta" },
    { label: "Microsoft Entra ID", value: "entra", hint: "groups by Object ID" },
    { label: "Another OIDC provider", value: "other", hint: "groups in the token" },
  ]);
  const region = await chooseRegion();
  const adminEmail = (await askUntil(`Their first admin's email (at ${domains.join(" or ")}):`, contact, (s) => atDomains(s, domains!), `An email at ${domains.join(" or ")}.`)).toLowerCase();

  let adminsGroup: string;
  let buildersGroup: string;
  let idp: OidcIdp | undefined;
  if (sso === "google-workspace") {
    say(dim("   Kuriko gives roles by Google Group. Their Workspace admin creates the groups if they don't exist (the setup sheet says how)."));
    const inDomains = (s: string) => atDomains(s, domains!);
    adminsGroup = (await askUntil("Admins group (email):", `kuriko-admins@${domains[0]}`, inDomains, `A group email at ${domains.join(" or ")}.`)).toLowerCase();
    buildersGroup = (await askUntil("Builders group (email):", `kuriko-builders@${domains[0]}`, (s) => inDomains(s) && s.toLowerCase() !== adminsGroup, "Another group email at their domain.")).toLowerCase();
  } else {
    const groupsClaim = await askUntil("Token claim with their groups:", "groups", (s) => /^[A-Za-z0-9_:.\/-]{1,100}$/.test(s), "A claim name, like groups.");
    say(dim(`   Groups exactly as the token carries them${sso === "entra" ? ": Entra sends Object IDs (like 1b2c3d4e-…), so ask them for those" : ""}.`));
    adminsGroup = await askUntil("Admins group:", sso === "entra" ? undefined : "kuriko-admins", isTokenGroup, "A group name or ID.");
    buildersGroup = await askUntil("Builders group:", sso === "entra" ? undefined : "kuriko-builders", (s) => isTokenGroup(s) && s !== adminsGroup, "Another group name or ID.");
    // The issuer comes from them later (on the setup sheet); a placeholder until then would be wrong, so it's asked at sign-in.
    idp = { provider: sso, issuer: "", groupsClaim };
  }
  return {
    host: "gcp",
    sso: sso === "google-workspace" ? "google-workspace" : "oidc",
    ...(idp ? { idp } : {}),
    managed: { name, contact, operator },
    project: managedProjectId(customerSlug(name), randomInt(10000)),
    region,
    domain: domains.join(","),
    adminEmail,
    adminsGroup,
    buildersGroup,
    groupsChosen: true,
    dbInstanceName: "",
  };
}

/** Writes the setup sheet into the install's folder (it has no secrets) and returns its path. */
function writeSheet(dir: string, a: Answers, u: ReturnType<typeof urls>): string {
  const file = join(dir, SETUP_SHEET);
  writeFileSync(file, renderSetupSheet(a, u));
  return file;
}

const sendSheet = (a: Answers, file: string, what: string) =>
  manual(`Send ${a.managed!.contact} the setup sheet`, [
    `${bold(shortPath(file))} has everything their IT does: ${what}.`,
    "It has no secrets in it. Send it however you talk to them.",
    "",
    `Waiting on them? Stop here (Ctrl-C) and run ${bold(`kuriko managed --dir ${a.project}`)} once they've done it.`,
  ]);

const MANAGED: Setup = {
  async signIn(dir, a, u) {
    if ((a.sso ?? "google-workspace") === "google-workspace") {
      // The OAuth client is Kuriko's to make (the project is Kuriko's); only Groups Reader is theirs.
      await googleSignIn(dir, a, u, "external");
      return;
    }
    const idp = a.idp!;
    const file = writeSheet(dir, a, u);
    if (!a.idpClientId) sendSheet(a, file, `adding Kuriko as an app in ${PROVIDER_NAMES[idp.provider]} (redirect URI ${u.redirect})`);
    step(`Sign-in with ${PROVIDER_NAMES[idp.provider]}`);
    let tokenEndpoint = "";
    for (;;) {
      const issuer = (await askUntil(`   Issuer ${dim(`(${ISSUER_HINTS[idp.provider]})`)}:`, idp.issuer || undefined, isIssuer, "An https URL with no query.")).replace(/\/$/, "");
      try {
        // Entra's and Okta's issuers have no trailing slash; the discovery document must say the same.
        tokenEndpoint = (await spinning("Reading its discovery document", () => gcp.oidcDiscovery(issuer))).tokenEndpoint;
      } catch (e) {
        warn(e instanceof Error ? e.message : String(e));
        continue;
      }
      if (issuer !== idp.issuer) {
        idp.issuer = issuer;
        save(dir, a);
      }
      done(`Issuer ${issuer}`);
      break;
    }
    for (;;) {
      const clientId = await askUntil("\n   Client ID:", a.idpClientId, isOidcClientId, "The app's client ID, as the provider shows it.");
      if (await storeClientSecret(dir, a, clientId, (secret) => gcp.oauthClientWorks(clientId, secret, u.redirect, tokenEndpoint))) break;
    }
  },
  async people(dir, a, u) {
    if ((a.sso ?? "google-workspace") !== "google-workspace") {
      done(`Groups come from the sign-in token's "${a.idp!.groupsClaim}" claim: ${a.adminsGroup} (admins), ${a.buildersGroup} (builders)`);
      return;
    }
    const file = writeSheet(dir, a, u);
    sendSheet(a, file, `assigning Groups Reader to ${u.webServiceAccount}, and the two groups`);
    say(dim("   Kuriko checks it at the end, once everything else is built."));
  },
  async warehouse() {
    say(dim(`\n   Data sources are added later, in ${POLICY_FILE}, once the customer says what tools should use.`));
    return { kind: "none" };
  },
  // Kuriko can't list the customer's groups: their directory isn't Kuriko's to read.
  groupComments: async () => "",
  async verify(a, u) {
    if ((a.sso ?? "google-workspace") === "google-workspace") {
      await checkGroupsReader(a, u, `${a.managed!.name}'s`, () =>
        say(dim(`   Waiting on their Workspace admin? Stop here (Ctrl-C) and run kuriko managed --dir ${a.project} later.`)),
      );
      return;
    }
    say(dim(`   Groups arrive in the token, so they're checked at ${a.adminEmail}'s first sign-in (the admin pages show what arrived).`));
  },
  async finish(dir, a, u, { bucket, version }) {
    writeSheet(dir, a, u);
    say(`
${bold(`Kuriko is running for ${a.managed!.name}.`)}

  Sign in:      ${bold(u.web)}
  MCP server:   ${bold(u.mcp)}
${connectLines(a.clients ?? DEFAULT_CLIENTS, u.mcp)}

Tell ${a.managed!.contact}: ${a.adminEmail} signs in first, at the address above. Builders are
whoever is in ${a.buildersGroup}; they connect their AI app with the MCP server address.
Data sources and access go in ${a.project}/${POLICY_FILE}; apply with kuriko policy apply.

Install config: ${shortPath(dir)} ${dim("(no secrets in it; state is in gs://" + bucket + ")")}`);
    await offerCommit([dir], `Managed install for ${a.managed!.name}: ${a.project} (Kuriko ${version})`);
  },
};
