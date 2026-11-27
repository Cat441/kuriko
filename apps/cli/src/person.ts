// kuriko person remove: someone has left, or their email address is going to someone else.
// Signs them out of Kuriko everywhere at once (browser sessions, every AI app's tokens), deletes
// their own connections to other services, and hands their tools to someone staying. Their address
// is then free for a new person; until then, a new person with it is refused at sign-in, so nobody
// inherits another person's connected accounts or tools. Runs inside the cloud, like policy apply.
import { isKurikoRun, type Answers } from "./config.ts";
import { remoteTask } from "./kuriko-run.ts";
import * as gcp from "./gcp.ts";
import { ensureUpToDate } from "./gitops.ts";
import { requireInstallsRoot, shortPath } from "./installs.ts";
import { task } from "./policy.ts";
import { chooseInstall } from "./status.ts";
import { inState, loadAnswers } from "./steps.ts";
import { bold, confirm, dim, done, say, step, warn } from "./ui.ts";

interface Plan {
  known: boolean;
  sessions: number;
  tools: string[];
  connections: string[];
  pendingRequests: number;
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const n = (k: number, one: string) => `${k} ${one}${k === 1 ? "" : "s"}`;

/** What removing someone does, in plain words. */
export function describeRemoval(email: string, toolsTo: string, p: Plan): string[] {
  return [
    p.known ? `Signs ${email} out of Kuriko everywhere (${n(p.sessions, "browser session")} now, and every AI app they connected)` : `${email} has never signed in to Kuriko`,
    p.tools.length ? `Hands ${n(p.tools.length, "tool")} to ${toolsTo}: ${p.tools.join(", ")}` : "They own no tools",
    p.connections.length ? `Deletes their own connections to ${p.connections.join(", ")}` : "They have no connected accounts",
    ...(p.pendingRequests ? [`Turns down ${n(p.pendingRequests, "pending access request")}`] : []),
    `Frees ${email} for whoever gets it next, who starts with nothing of theirs`,
  ];
}

export async function person(email: string, opts: { dir?: string; to?: string; yes?: boolean }) {
  if (!EMAIL.test(email)) throw new Error(`Not an email address: ${email}`);
  if (!opts.to || !EMAIL.test(opts.to)) throw new Error("Say who takes over their tools: kuriko person remove <email> --to <their manager's email>");
  const [who, toolsTo] = [email.toLowerCase(), opts.to.toLowerCase()];
  if (who === toolsTo) throw new Error("Their tools must go to someone else.");

  step("Checking this machine");
  await ensureUpToDate(requireInstallsRoot(process.cwd(), opts.dir));
  const dir = await chooseInstall(opts.dir, "Which install?", ["installed"], { partial: "finish it with kuriko install" });
  const a: Answers = loadAnswers(dir);
  // An install Kuriko runs: the same steps, run there by Kuriko once it has checked you're an admin.
  const remote = isKurikoRun(a) ? a : null;
  await gcp.requireSignIn(remote ? { gcloudOnly: true } : {});
  if (!remote && !(await inState(dir, "module.kuriko.google_cloud_run_v2_job.migrate"))) throw new Error(`${a.project} isn't fully installed yet. Finish it with kuriko install`);
  done(`Install ${bold(a.project)} ${dim(`(${shortPath(dir)}${remote ? ", run by Kuriko" : ""})`)}`);

  const plan = remote
    ? await remoteTask<Plan>(remote, "person-plan", { email: who, to: toolsTo }, `Looking up ${who}`)
    : await task<Plan>(a, `Looking up ${who}`, ["person-plan", who, toolsTo], "kuriko person");
  say("");
  for (const line of describeRemoval(who, toolsTo, plan)) say(`    ${line}`);
  warn(`Remove them at your sign-in provider too, or they can sign in again (as a new person, with none of this).`);
  if (!opts.yes && !(await confirm(`\nRemove ${who} from ${a.project}?`, false))) {
    say("Nothing changed.");
    return;
  }
  let by: string;
  if (remote) by = (await remoteTask<{ by: string }>(remote, "person-remove", { email: who, to: toolsTo }, "Removing")).by;
  else {
    by = await gcp.account();
    await task<Plan>(a, "Removing, in the cloud", ["person-remove", who, toolsTo, by], "kuriko person");
  }
  done(`${who} is removed from ${a.project} (recorded in the audit log as ${by})`);
}
