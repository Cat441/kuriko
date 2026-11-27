// kuriko install, first time on this machine: where the installs folder goes. It holds each install's
// answers, Terraform config and policy.yaml (no secrets), so it belongs in git: ideally the team's own
// Terraform repo, where Kuriko's config is reviewed and versioned like everything else.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { run } from "./exec.ts";
import { makeInstallsFolder } from "./init.ts";
import { MARKER, REPO, shortPath } from "./installs.ts";
import { ask, bold, dim, done, say, step, warn } from "./ui.ts";

/** The top of the git repo `dir` is in, or null. */
export async function gitTop(dir: string): Promise<string | null> {
  try {
    return (await run("git", ["-C", dir, "rev-parse", "--show-toplevel"])).trim();
  } catch {
    return null;
  }
}

/**
 * Where to suggest the installs folder: a kuriko/ folder in the repo you're in (likely your Terraform
 * repo), else kuriko-installs here. Never inside the Kuriko checkout itself.
 */
export function suggestFolder(cwd: string, top: string | null, kurikoRepo = REPO): { path: string; inRepo: boolean } {
  if (top && resolve(top) !== resolve(kurikoRepo)) return { path: join(top, "kuriko"), inRepo: true };
  const base = top ? dirname(resolve(kurikoRepo)) : resolve(cwd);
  return { path: join(base, "kuriko-installs"), inRepo: false };
}

/** Asks where the installs folder goes, makes it, and returns it. */
export async function chooseInstallsFolder(cwd = process.cwd()): Promise<string> {
  step("Where Kuriko keeps its config");
  say("  Each install is a folder of plain files: its answers, policy.yaml (who can use which data), and, for");
  say("  an install in your own cloud, the Terraform that runs it. No secrets. Keep it in git so changes are");
  say("  reviewed and nothing is lost; you (or a coding agent) change policy.yaml there and apply it.");
  const suggested = suggestFolder(cwd, await gitTop(cwd));
  say("");
  say(`  ${bold("If your team has a Terraform repo, put it there")} (e.g. infra/kuriko): Kuriko's config is then`);
  say("  reviewed in pull requests, versioned and applied like the rest of your infrastructure.");
  say("  Otherwise, a folder of its own that you make a private git repo.");
  if (suggested.inRepo) say(dim(`\n  You're in ${shortPath(dirname(suggested.path))}, so it's suggested there.`));
  for (;;) {
    const answer = (await ask("\n  Folder:", shortPath(suggested.path))).replace(/^~(?=\/|$)/, homedir());
    const dir = resolve(cwd, answer);
    if (resolve(dir).startsWith(resolve(REPO) + "/") || resolve(dir) === resolve(REPO)) {
      warn("That's inside the Kuriko checkout. Pick a folder outside it.");
      continue;
    }
    if (existsSync(dir) && !existsSync(join(dir, MARKER)) && readdirSync(dir).length) {
      warn(`${shortPath(dir)} isn't empty. Pick a new folder (Kuriko makes it), or an empty one.`);
      continue;
    }
    const { isRepo } = await makeInstallsFolder(dir);
    done(`Config goes in ${shortPath(dir)}${isRepo ? ` ${dim(`(in the git repo ${basename((await gitTop(dir)) ?? dir)})`)}` : ""}`);
    say(dim(`  Run kuriko from inside it later (or set KURIKO_INSTALLS=${dir}), so it finds your installs.`));
    return dir;
  }
}
