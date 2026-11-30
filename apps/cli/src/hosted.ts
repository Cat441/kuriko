// kuriko install → Managed by Kuriko: Kuriko runs the install, in a Google Cloud project of its own used
// only for this company. This side does what only the company's Workspace admin can, with their own
// gcloud: proves who they are (an identity token), makes the Google OAuth client in their own
// organization, chooses or creates the groups, and gives Kuriko Groups Reader. Kuriko's provisioner
// (Kuriko's own service) does the rest, and this shows what it's doing as it goes.
// No folder, Terraform, Docker or Google Cloud bill needed here. Run it again to pick up where it
// stopped: Kuriko knows the install by the access key.
import { randomInt } from "node:crypto";
import { DEFAULT_CLIENTS, KNOWN_CLIENTS } from "@kuriko/access";
import { isClientId, type Answers, type KurikoRun } from "./config.ts";
import { CommandError, has } from "./exec.ts";
import * as gcp from "./gcp.ts";
import { chooseGroups, chooseRegion, connectLines, groupsReaderSteps, readyGroups, askUntil } from "./install.ts";
import { ensureUpToDate, offerCommit } from "./gitops.ts";
import { installsRoot, shortPath } from "./installs.ts";
import { remotePolicy, writeKurikoRunFolder } from "./kuriko-run.ts";
import { POLICY_FILE } from "./policy.ts";
import { chooseInstallsFolder } from "./where.ts";
import { ask, askSecret, bold, choose, dim, done, manual, say, selectMany, spinning, step, warn } from "./ui.ts";

/** Where people reach Kuriko about their install. */
export const SUPPORT = "https://kuriko.dev/contact";

/** Kuriko's provisioner. KURIKO_PROVISIONER_URL points a run at another (a test one, or a local one). */
const PROVISIONER = (process.env.KURIKO_PROVISIONER_URL || "https://provision.kuriko.dev").replace(/\/$/, "");

/** The install as the provisioner shows it. */
interface Hosted {
  id: string;
  project: string;
  region: string;
  domain: string;
  adminEmail: string;
  version: string;
  state: "queued" | "running" | "waiting" | "ready" | "failed";
  waitingFor: "sign-in" | "groups" | "groups-reader" | string | null;
  error: string | null;
  working: boolean;
  clients: string[];
  signIn: { clientId: string | null; stored: boolean };
  groups: { admins: string | null; builders: string | null };
  urls: { web: string; mcp: string; redirect: string; webServiceAccount: string } | null;
  /** The install's service accounts exist, so Groups Reader can name kuriko-web's. */
  accountsReady: boolean;
  log: string[];
  next: number;
}

class Api {
  next = 0;
  private token = "";
  private tokenAt = 0;
  private readonly key: string;
  constructor(key: string) {
    this.key = key;
  }

  /** A fresh Google identity token (they last an hour; this refreshes after 45 minutes). */
  private async identity() {
    if (!this.token || Date.now() - this.tokenAt > 45 * 60_000) {
      this.token = await gcp.identityToken();
      this.tokenAt = Date.now();
    }
    return this.token;
  }

  async call(method: string, path: string, body?: unknown, opts: { identity?: boolean } = {}): Promise<{ status: number; body: Hosted & { error?: string; checked?: boolean } }> {
    let res: Response;
    try {
      res = await fetch(`${PROVISIONER}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.key}`,
          ...(opts.identity === false ? {} : { "x-kuriko-google-identity": await this.identity() }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (e) {
      throw new Error(`Couldn't reach Kuriko (${PROVISIONER}): ${e instanceof Error ? e.message : String(e)}. Check your connection and run this again.`);
    }
    const parsed = (await res.json().catch(() => ({}))) as Hosted & { error?: string };
    return { status: res.status, body: parsed };
  }

  /** The call's result, or its error message thrown. */
  async must(method: string, path: string, body?: unknown, opts: { identity?: boolean } = {}): Promise<Hosted & { checked?: boolean }> {
    const r = await this.call(method, path, body, opts);
    if (r.status >= 400) throw new Error(r.body.error ?? `Kuriko answered ${r.status}.`);
    return r.body;
  }

  /** The install now, printing what Kuriko has done since last time. */
  async status(): Promise<Hosted> {
    const h = await this.must("GET", `/v1/installs/current?after=${this.next}`, undefined, { identity: false });
    for (const line of h.log) say(dim(`  ${line.replace(/^\s+/, "")}`));
    this.next = h.next;
    return h;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function installHosted() {
  say(`
${bold("Managed by Kuriko")}

Kuriko runs your install, in a Google Cloud project of its own used only for your company. Nobody
else's tools or data are in it, and it holds your sign-in and data-source credentials in its own
Secret Manager. Your people sign in with their Google Workspace accounts; only yours can get in.

You'll need: your Kuriko access key, and a Google Workspace admin account signed in to gcloud. It
takes about 30 minutes, mostly Kuriko building your install while you do three things in Google's
admin pages. Stop any time (Ctrl-C) and run kuriko install again: it picks up where it stopped.`);

  // ------------------------------------------------------------ who you are
  step("Checking this machine");
  if (!(await has("gcloud", "--version"))) throw new Error("gcloud isn't installed (Google Cloud's CLI: https://cloud.google.com/sdk/docs/install).");
  const admin = await gcp.account().catch(() => "");
  if (!admin) throw new Error("gcloud isn't signed in. Run: gcloud auth login");
  const domain = admin.split("@")[1] ?? "";
  if (/^(gmail|googlemail)\.com$/.test(domain)) throw new Error(`gcloud is signed in as ${admin}. Sign in with your Google Workspace admin account instead: gcloud auth login`);
  // Only gcloud: Terraform never runs here (Kuriko runs it), so its sign-in isn't needed.
  await gcp.requireSignIn({ gcloudOnly: true });
  done(`Signed in as ${admin}`);

  step("Your Kuriko access key");
  say(dim("   It came from Kuriko, and looks like kuriko_ followed by 64 letters and digits. It isn't saved here."));
  let api: Api;
  let h: Hosted | null;
  for (;;) {
    const key = (await askSecret("   Access key (hidden as you type or paste):")).trim();
    if (!/^kuriko_[0-9a-f]{64}$/.test(key)) {
      warn("That isn't an access key: they start with kuriko_ and have 64 letters and digits after it.");
      continue;
    }
    api = new Api(key);
    const r = await spinning("Checking it with Kuriko", () => api.call("GET", "/v1/installs/current", undefined, { identity: false }));
    if (r.status === 401) {
      warn(r.body.error ?? "Kuriko doesn't recognise that key.");
      continue;
    }
    if (r.status >= 400 && r.status !== 404) throw new Error(r.body.error ?? `Kuriko answered ${r.status}.`);
    h = r.status === 404 ? null : r.body;
    done(h ? `It's ${h.domain}'s install (${h.project})` : "Kuriko accepts it");
    break;
  }

  // ------------------------------------------------------------ start (or carry on)
  if (!h) {
    const region = await chooseRegion();
    const clients = await selectMany(
      "\nWhich AI apps can people connect with?",
      KNOWN_CLIENTS.map((c) => ({ label: c.name, value: c.id, hint: c.notYet ? "not yet" : c.where, disabled: !!c.notYet })),
      (id) => DEFAULT_CLIENTS.includes(id),
    );
    step("The plan");
    const row = (k: string, v: string) => say(`  ${dim(k.padEnd(10))}${v}`);
    row("Runs in", `Kuriko's Google Cloud, a project used only for ${bold(domain)} · ${region}`);
    row("Sign-in", `Google Workspace · people at ${bold(domain)}`);
    row("You do", "a Google OAuth client, two groups, and Groups Reader (each explained as it comes)");
    say("");
    h = await spinning("Starting your install at Kuriko", () => api.must("POST", "/v1/installs", { region, clients }));
    done(`Kuriko is making ${h.project}`);
  } else if (h.state === "ready") {
    return await finished(h);
  } else {
    // A worker that stopped (it failed, or got tired of waiting) starts again.
    if (!h.working) h = await spinning("Asking Kuriko to carry on", () => api.must("POST", "/v1/installs/current/resume"));
    done(`Carrying on with ${h.project}`);
  }
  if (h.domain !== domain) throw new Error(`This access key's install is for ${h.domain}, but gcloud is signed in as ${admin}.`);

  // ------------------------------------------------------------ the OAuth client, in your organization
  h = await until(api, "Kuriko is making your project", (x) => !!x.urls);
  if (!h.signIn.stored && !h.signIn.clientId) await signIn(api, h, admin, domain);

  // ------------------------------------------------------------ the groups
  if (!h.groups.admins || !h.groups.builders) {
    const quota = (await gcp.signinProjects())[0];
    const a: Answers = {
      project: quota ?? h.project, region: h.region, domain, adminEmail: admin, adminsGroup: `kuriko-admins@${domain}`, buildersGroup: `kuriko-builders@${domain}`, dbInstanceName: "",
    };
    await chooseGroups(a);
    await readyGroups(a);
    h = await api.must("PUT", "/v1/installs/current/groups", { admins: a.adminsGroup, builders: a.buildersGroup });
    done("Kuriko has your groups");
  }

  // ------------------------------------------------------------ Groups Reader
  if (h.state !== "ready") {
    // Google's Admin console can't find kuriko-web's account until Kuriko has made it.
    h = await until(api, "Kuriko is making your install's accounts", (x) => x.accountsReady);
    manual("Let Kuriko see group membership (Groups Reader role, in the Google Admin console)", groupsReaderSteps(h.urls!));
    await ask("   Press Enter when you've assigned it.");
  }

  // ------------------------------------------------------------ the rest, at Kuriko
  step("Kuriko is building your install");
  say(dim("   About 20 minutes from the start, mostly the database. What it does shows here as it goes."));
  h = await until(api, "Building", (x) => x.state === "ready");
  await finished(h);
}

/** Polls the install, printing Kuriko's progress, until `done` says so. Stops on a failure; restarts a worker that gave up waiting. */
async function until(api: Api, what: string, ready: (h: Hosted) => boolean): Promise<Hosted> {
  let said: string | null = null;
  for (;;) {
    const h = await spinning(what, async () => {
      for (;;) {
        const x = await api.status();
        if (ready(x) || x.state === "failed" || (x.state === "waiting" && !x.working) || x.waitingFor !== said) return x;
        await sleep(3000);
      }
    });
    if (ready(h)) return h;
    if (h.state === "failed") {
      warn(`Kuriko stopped: ${h.error ?? "something went wrong"}`);
      await ask(`   Press Enter to try again (or Ctrl-C, and tell Kuriko: ${SUPPORT}).`);
      await api.must("POST", "/v1/installs/current/resume");
      continue;
    }
    if (h.state === "waiting" && !h.working) {
      await api.must("POST", "/v1/installs/current/resume");
      continue;
    }
    said = h.waitingFor;
    if (said === "groups-reader") say(dim(`   Waiting for Groups Reader on ${h.urls?.webServiceAccount} to take effect (it can take a few minutes)…`));
  }
}

/** The Google OAuth client: made in a small project in the company's own organization, so it's Internal. */
async function signIn(api: Api, h: Hosted, admin: string, domain: string) {
  step("Sign-in with Google");
  let project = (await spinning("Looking for your Kuriko sign-in project", () => gcp.signinProjects()))[0];
  if (!project) {
    say("  Google needs an OAuth app for your people to sign in. It goes in a small project in your own");
    say(`  organization, so it can be ${bold("Internal")} (only ${domain} can use it). The project needs no billing.`);
    const orgs = await spinning("Finding your organization", () => gcp.organizations());
    if (!orgs.length) throw new Error(`${admin} can't see a Google Cloud organization. Sign in with a Workspace admin account.`);
    const org = await choose("Organization:", orgs.map((o) => ({ label: o.name, value: o, hint: o.id })));
    for (;;) {
      project = `kuriko-signin-${randomInt(1000, 10000)}`;
      try {
        await spinning(`Creating ${project}`, () => gcp.createSigninProject(project!, org.id));
        break;
      } catch (e) {
        if (!(e instanceof CommandError && /already (in use|exists)/i.test(e.stderr))) throw e;
      }
    }
    done(`Created ${project} (it only holds the OAuth app)`);
  } else done(`Using ${project}`);
  // Lets gcloud's group calls (choosing and creating the groups next) count against this project.
  await spinning("Turning on Cloud Identity there (for the groups)", () => gcp.enableApis(project!, ["cloudidentity.googleapis.com"]));

  manual("Let people sign in with Google (an OAuth app, in Google Cloud)", [
    `1. Open ${bold(`https://console.cloud.google.com/auth/clients/create?project=${project}`)}`,
    `   If Google first asks you to set up the app (${bold("Get started")}): App name ${bold("Kuriko")}, support email: you,`,
    `   Audience: ${bold("Internal")}, contact email: you. Agree, ${bold("Create")}, then open the link again.`,
    "",
    `2. Application type: ${bold("Web application")}. Name: ${bold("Kuriko")}.`,
    `   Under Authorized redirect URIs, ${bold("Add URI")} and paste exactly:`,
    `   ${bold(h.urls!.redirect)}`,
    `   Then ${bold("Create")}. A dialog shows the Client ID and Client secret: keep it open.`,
  ]);
  for (;;) {
    const clientId = await askUntil("\n   Client ID:", undefined, isClientId, "It looks like 1234567890-abc123.apps.googleusercontent.com.");
    say(dim("   The secret goes straight to your install's Secret Manager, through Kuriko. It isn't shown or saved here."));
    const clientSecret = (await askSecret("   Client secret (hidden as you type or paste):")).trim();
    if (!clientSecret) continue;
    const r = await spinning("Checking them with Google, at Kuriko", () => api.call("PUT", "/v1/installs/current/sign-in", { clientId, clientSecret }));
    if (r.status === 422) {
      warn(r.body.error ?? "Google doesn't accept those together.");
      continue;
    }
    if (r.status >= 400) throw new Error(r.body.error ?? `Kuriko answered ${r.status}.`);
    done(`Kuriko has your OAuth client${r.body.checked ? ", and Google accepts it" : ""}`);
    return;
  }
}

/** The install as its folder in the installs repo has it (kuriko.json): who it is and where, no secrets. */
function folderAnswers(h: Hosted): KurikoRun {
  return {
    host: "gcp",
    sso: "google-workspace",
    managed: { name: h.domain, contact: h.adminEmail, operator: "kuriko-provisioner", installId: h.id, provisioner: PROVISIONER, web: h.urls!.web, mcp: h.urls!.mcp },
    project: h.project,
    region: h.region,
    domain: h.domain,
    adminEmail: h.adminEmail,
    adminsGroup: h.groups.admins!,
    buildersGroup: h.groups.builders!,
    groupsChosen: true,
    dbInstanceName: "",
    clients: h.clients,
  };
}

async function finished(h: Hosted) {
  // Its folder in the installs repo: policy.yaml to change (or have a coding agent change), and
  // kuriko policy plan / apply to make it live, as for any install.
  const root = installsRoot() ?? (await chooseInstallsFolder());
  await ensureUpToDate(root);
  const a = folderAnswers(h);
  const policy = await spinning("Getting your install's policy.yaml", () => remotePolicy(a)).catch(() => null);
  const dir = writeKurikoRunFolder(root, a, policy);
  say(`
${bold("Kuriko is ready.")}

  Sign in:      ${bold(h.urls!.web)}
  MCP server:   ${bold(h.urls!.mcp)}
${connectLines(h.clients.length ? h.clients : DEFAULT_CLIENTS, h.urls!.mcp)}

To let someone build: add them to ${h.groups.builders} and send them the MCP server address.
Everyone else at ${h.domain} can sign in and use the tools shared with them.

Who can use which data, data sources and AI apps are in ${bold(`${shortPath(dir)}/${POLICY_FILE}`)}. Change it (or
ask a coding agent to), then run ${bold("kuriko policy plan")} and ${bold("kuriko policy apply")}. A data source's credential
goes in with ${bold("kuriko secret set <name>")}. Any of your Kuriko admins can do this; Kuriko checks each time.
Kuriko keeps the install itself running and moves it to new versions of Kuriko. Stuck? ${SUPPORT}`);
  await offerCommit([dir], `Kuriko for ${h.domain} (run by Kuriko): ${h.project}`);
}
