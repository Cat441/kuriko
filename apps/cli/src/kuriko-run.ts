// Installs Kuriko runs for a company (Managed by Kuriko), from the company's side. Their folder in the
// installs repo has kuriko.json and policy.yaml, like any install, but no Terraform: the company has
// no access to the install's project. So what runs inside the install (planning and applying
// policy.yaml, removing someone, storing a credential) goes to Kuriko's provisioner as a task, which
// runs it there once it has checked the person asking is one of the install's Kuriko admins.
// Everything else (reading the file, showing the changes, asking first) is the same code as for any
// install. Who's asking comes from their own gcloud (a Google identity token); nothing is stored here.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Answers, KurikoRun } from "./config.ts";
import * as gcp from "./gcp.ts";
import { ANSWERS } from "./steps.ts";
import { POLICY_FILE } from "./policy.ts";
import { spinning } from "./ui.ts";

export type TaskKind = "policy-plan" | "policy-apply" | "person-plan" | "person-remove" | "secret-set";

/** A provisioner call as the person signed in to gcloud. */
async function call<T>(a: KurikoRun, method: string, path: string, body?: unknown): Promise<T> {
  let token: string;
  try {
    token = await gcp.identityToken();
  } catch {
    throw new Error("gcloud isn't signed in (Kuriko knows who you are from it). Run: gcloud auth login");
  }
  let res: Response;
  try {
    res = await fetch(`${a.managed.provisioner}/v1/installs/${a.managed.installId}${path}`, {
      method,
      headers: { "x-kuriko-google-identity": token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    throw new Error(`Couldn't reach Kuriko (${a.managed.provisioner}): ${e instanceof Error ? e.message : String(e)}`);
  }
  const parsed = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (res.status >= 400) throw new Error(parsed.error ?? `Kuriko answered ${res.status}.`);
  return parsed;
}

interface TaskView<T> {
  id: string;
  state: "queued" | "running" | "done" | "failed";
  result: T | null;
  error: string | null;
}

/**
 * Runs a task in the install, through Kuriko, and returns its result. Takes a minute or two: Kuriko
 * starts a worker, checks you're an admin of the install, then runs it there.
 */
export async function remoteTask<T>(a: KurikoRun, kind: TaskKind, input: Record<string, unknown>, what: string): Promise<T> {
  // Kuriko starts a worker and checks you're an admin first, so this takes a minute or two.
  return spinning(`${what}, at Kuriko (a minute or two)`, async () => {
    const started = await call<TaskView<T>>(a, "POST", "/tasks", { kind, input });
    const until = Date.now() + 20 * 60_000;
    for (let t = started; ; ) {
      if (t.state === "done") return t.result as T;
      if (t.state === "failed") throw new Error(t.error ?? `${what} failed at Kuriko.`);
      if (Date.now() > until) throw new Error(`${what} is taking longer than it should at Kuriko. Run it again in a few minutes.`);
      await new Promise((r) => setTimeout(r, 3000));
      t = await call<TaskView<T>>(a, "GET", `/tasks/${started.id}`);
    }
  });
}

/** The policy.yaml the install has applied (null before its first apply). */
export async function remotePolicy(a: KurikoRun): Promise<string | null> {
  return (await call<{ policy: string | null }>(a, "GET", "/policy")).policy;
}

/**
 * Writes (or rewrites) an install's folder in the installs repo: kuriko.json (who it is, no secrets)
 * and, if there isn't one yet, its policy.yaml. Returns the folder.
 */
export function writeKurikoRunFolder(root: string, a: KurikoRun, policy: string | null): string {
  const dir = join(root, a.project);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ANSWERS), JSON.stringify(a, null, 2) + "\n");
  if (policy && !existsSync(join(dir, POLICY_FILE))) writeFileSync(join(dir, POLICY_FILE), policy);
  return dir;
}

/** Commands that only make sense where you run the cloud yourself say so for a Kuriko-run install. */
export function refuseKurikoRun(a: Answers, command: string) {
  if (a.managed?.installId)
    throw new Error(`Kuriko runs ${a.project} for you, so there's nothing to ${command} here: Kuriko moves it to new versions. Ask Kuriko if you need something changed: https://kuriko.dev/contact`);
}
