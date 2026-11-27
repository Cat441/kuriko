// kuriko secret set <name>: stores a data source's credential (an API token, a database URL, a key)
// in the install's own Secret Manager, for policy.yaml to name. Typed hidden (or piped in, e.g. from a
// password manager's CLI), never shown, never written to a file. In your own cloud it's stored with
// your gcloud; for an install Kuriko runs, it goes through Kuriko, which checks you're an admin there.
import { isKurikoRun } from "./config.ts";
import * as gcp from "./gcp.ts";
import { ensureUpToDate } from "./gitops.ts";
import { requireInstallsRoot, shortPath } from "./installs.ts";
import { remoteTask } from "./kuriko-run.ts";
import { POLICY_FILE } from "./policy.ts";
import { chooseInstall } from "./status.ts";
import { loadAnswers } from "./steps.ts";
import { askSecret, bold, dim, done, say, spinning, step } from "./ui.ts";

/** Secret Manager's rules for a secret's name, minus Kuriko's own (kuriko-*), which only Kuriko sets. */
export function checkSecretName(name: string): string | null {
  if (!/^[A-Za-z0-9_-]{1,255}$/.test(name)) return "A secret's name is letters, digits, - and _ (up to 255).";
  if (/^kuriko-/i.test(name)) return "Names starting kuriko- are Kuriko's own secrets. Choose another, like hubspot-token.";
  return null;
}

async function readValue(): Promise<string> {
  if (process.stdin.isTTY) return (await askSecret("   Value (hidden as you type or paste):")).trim();
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

export async function secret(name: string, opts: { dir?: string }) {
  const bad = checkSecretName(name);
  if (bad) throw new Error(bad);
  step("Checking this machine");
  await ensureUpToDate(requireInstallsRoot(process.cwd(), opts.dir));
  const dir = await chooseInstall(opts.dir, "Which install is it for?", ["installed"], { partial: "finish it with kuriko install" });
  const a = loadAnswers(dir);
  const remote = isKurikoRun(a) ? a : null;
  await gcp.requireSignIn({ gcloudOnly: true });
  done(`Install ${bold(a.project)} ${dim(`(${shortPath(dir)}${remote ? ", run by Kuriko" : ""})`)}`);

  step(`Secret ${name}`);
  say(dim(`   It goes straight to ${remote ? "your install's" : `${a.project}'s`} Secret Manager. It isn't shown or saved anywhere else.`));
  const value = await readValue();
  if (!value) throw new Error("No value given; nothing was stored.");
  if (value.length > 64 * 1024) throw new Error("That's over 64 KB, bigger than any credential should be.");
  if (remote) await remoteTask(remote, "secret-set", { name, value }, `Storing ${name}`);
  else await spinning(`Storing ${name}`, () => gcp.storeSecret(a.project, name, value, "managed-by=kuriko-admin"));
  done(`${name} is stored in ${a.project}'s Secret Manager`);
  say(dim(`   Name it in ${POLICY_FILE} (secret: ${name}) for a data source, then: kuriko policy plan`));
}
