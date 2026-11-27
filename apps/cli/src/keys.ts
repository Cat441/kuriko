// Free access keys, from Kuriko's registry (registry.kuriko.dev). Signing in goes through the
// browser: the CLI shows a code and opens the registry's page, you sign in there with GitHub or
// Google and approve the code, and the CLI collects a session for 12 hours, kept in ~/.config/kuriko
// (yours only). No provider's token reaches this machine.
//
//   kuriko keys                  your keys, and when each was last used
//   kuriko keys create <label>    a new key, shown once (kuriko install makes one for you)
//   kuriko keys revoke <key>     by prefix (kuriko_1a2b3c4d) or ID
//   kuriko keys sign-out         forget the session
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { RELEASE_REGISTRY } from "./release.ts";
import { bold, dim, done, say, spinning, step } from "./ui.ts";

export interface KeyView {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

interface Saved {
  url: string;
  /** Who it's signed in as: a GitHub login or a Google email. */
  name: string;
  session: string;
  expiresAt: number;
}

/** Where the session is kept: $XDG_CONFIG_HOME/kuriko, or ~/.config/kuriko. */
export const sessionFile = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "kuriko", "registry-session.json");

function load(url: string): Saved | null {
  try {
    const s = JSON.parse(readFileSync(sessionFile(), "utf8")) as Saved;
    // Five minutes' margin, so a session doesn't run out halfway through an install step.
    return s.url === url && s.expiresAt - 5 * 60_000 > Date.now() ? s : null;
  } catch {
    return null;
  }
}

function save(s: Saved) {
  const f = sessionFile();
  mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
  writeFileSync(f, JSON.stringify(s), { mode: 0o600 });
  chmodSync(f, 0o600);
}

export function signOut() {
  if (existsSync(sessionFile())) rmSync(sessionFile());
}

class RegistryError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function call<T>(url: string, method: string, path: string, body?: unknown, session?: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${url}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(session ? { authorization: `Bearer ${session}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new Error(`Couldn't reach Kuriko's registry (${new URL(url).host}). Check your connection and try again.`);
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new RegistryError(res.status, data.error ?? `Kuriko's registry answered ${res.status}.`);
  return data as T;
}

type Pause = (ms: number) => Promise<void>;
const sleep: Pause = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Signs in through the browser: the registry gives a code and a page to approve it on, and a secret
 * to collect the session with. `show` tells the person (and opens the page); `pause` is for tests.
 */
export async function signIn(url: string, show: (page: string, code: string) => void, pause: Pause = sleep): Promise<Saved> {
  const d = await call<{ code: string; poll: string; url: string; interval: number; expires_in: number }>(url, "POST", "/api/cli/start");
  show(d.url, d.code);
  const giveUp = Date.now() + d.expires_in * 1000;
  while (Date.now() < giveUp) {
    await pause(d.interval * 1000);
    const t = await call<{ status: string; name?: string; session?: string; expires_in?: number }>(url, "POST", "/api/cli/token", { poll: d.poll });
    if (t.status === "ok" && t.session && t.name) {
      const s = { url, name: t.name, session: t.session, expiresAt: Date.now() + (t.expires_in ?? 0) * 1000 };
      save(s);
      return s;
    }
    if (t.status !== "pending") break;
  }
  throw new Error("The sign-in code ran out before it was approved. Run this again for a new one.");
}

/** Opens a page in the browser, if this machine has one; the link is printed either way. */
function openBrowser(page: string) {
  const [cmd, args] = process.platform === "darwin" ? ["open", [page]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", page]] : ["xdg-open", [page]];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {}
}

const showCode = (page: string, code: string) => {
  say(`\n   Sign in to make your free key. Opening ${bold(page)}`);
  say(`   ${dim("(open it yourself if nothing happens).")} Sign in with GitHub or Google, and check it shows ${bold(code)}.`);
  openBrowser(page);
};

/** The saved session, or a new sign-in. Call it before a spinner: signing in prints a code to enter. */
export const signedIn = async (url: string, pause?: Pause) => load(url) ?? signIn(url, showCode, pause);

/** A registry API call as the signed-in person: the saved session, or a new sign-in if there's none or it ran out. */
async function asMe<T>(url: string, method: string, path: string, body?: unknown, pause?: Pause): Promise<{ name: string; result: T }> {
  let s = load(url);
  for (let attempt = 0; ; attempt++) {
    if (!s) s = await signIn(url, showCode, pause);
    try {
      return { name: s.name, result: await call<T>(url, method, path, body, s.session) };
    } catch (e) {
      if (!(e instanceof RegistryError) || e.status !== 401 || attempt > 0) throw e;
      signOut();
      s = null;
    }
  }
}

export const listKeys = (url: string, pause?: Pause) => asMe<{ keys: KeyView[] }>(url, "GET", "/api/keys", undefined, pause);
export const createKey = (url: string, name: string, pause?: Pause) => asMe<KeyView & { key: string }>(url, "POST", "/api/keys", { name }, pause);
export const revokeKey = (url: string, ref: string, pause?: Pause) => asMe<{ revoked: boolean }>(url, "POST", "/api/keys/revoke", { key: ref }, pause);

// ------------------------------------------------------------------ the command

const day = (iso: string | null) => (iso ? iso.slice(0, 10) : "never");

export async function keys(args: string[], url = RELEASE_REGISTRY.upstream) {
  const [sub = "list", arg] = args;
  if (sub === "sign-out") {
    signOut();
    return done("Signed out of Kuriko's registry on this machine");
  }
  if (!["list", "create", "revoke"].includes(sub)) {
    throw new Error('Say "kuriko keys", "kuriko keys create <label>", "kuriko keys revoke <key>" or "kuriko keys sign-out".');
  }
  if (sub !== "list" && !arg) {
    throw new Error(sub === "create" ? 'Give the key a label: "kuriko keys create <label>", e.g. acme-prod. Anything that tells you which install this key is for.' : 'Say which key: "kuriko keys revoke kuriko_1a2b3c4d" (its prefix, from kuriko keys).');
  }
  await signedIn(url);
  if (sub === "list") {
    const { name, result } = await listKeys(url);
    step(`Access keys made by ${bold(name)}`);
    if (!result.keys.length) return say(`   None yet. ${bold("kuriko install")} makes one for each install, or run ${bold("kuriko keys create <label>")}.`);
    const width = Math.max(...result.keys.map((k) => k.name.length), 7);
    say(dim(`   ${"Install".padEnd(width)}  Key                Made        Last used`));
    for (const k of result.keys) {
      const line = `   ${k.name.padEnd(width)}  ${k.prefix}…   ${day(k.createdAt)}  ${day(k.lastUsedAt)}`;
      say(k.revokedAt ? dim(`${line}  revoked ${day(k.revokedAt)}`) : line);
    }
    return say(dim(`\n   Also at ${url}/keys`));
  }
  if (sub === "create") {
    const { name, result } = await spinning("Making a key", () => createKey(url, arg!));
    done(`Key for ${bold(result.name)}, made by ${name}. It's shown once; only its hash is kept:`);
    say(`\n   ${result.key}\n`);
    return say(dim(`   Paste it when kuriko install asks. It goes into the install's own Secret Manager.`));
  }
  if (sub === "revoke") {
    await spinning(`Revoking ${arg}`, () => revokeKey(url, arg!));
    done(`Revoked ${arg}. Installs and upgrades with it stop within 15 minutes; an install already running keeps running.`);
    return;
  }
}
