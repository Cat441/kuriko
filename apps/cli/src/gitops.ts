// The installs repo is shared through git: who can clone it can see the installs; who also has
// cloud permissions on a project can change that install. These keep the repo and the cloud in step.
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import { run } from "./exec.ts";
import { installsRoot, shortPath } from "./installs.ts";
import { bold, confirm, done, say, spinning, warn } from "./ui.ts";

const git = (dir: string, args: string[]) => run("git", ["-C", dir, ...args]);

async function top(path: string): Promise<string | null> {
  // git runs in a folder: for a file (policy.yaml), the one it's in.
  const dir = existsSync(path) && statSync(path).isFile() ? dirname(path) : path;
  try {
    return (await git(dir, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    return null;
  }
}

async function branch(repo: string): Promise<string> {
  return (await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "HEAD")).trim();
}

async function upstream(repo: string): Promise<string | null> {
  try {
    return (await git(repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])).trim();
  } catch {
    return null;
  }
}

/**
 * Before changing an install: the repo must have everyone else's changes, or this run could act on
 * stale config (e.g. a version someone has since upgraded past).
 */
export async function ensureUpToDate(root: string) {
  const repo = await top(root);
  if (!repo) return;
  const up = await upstream(repo);
  if (!up) return;
  await spinning("Checking the installs repo is up to date", () => git(repo, ["fetch", "--quiet"]));
  const behind = Number((await git(repo, ["rev-list", "--count", "HEAD..@{u}"])).trim());
  if (behind > 0) throw new Error(`The installs repo is ${behind} commit${behind === 1 ? "" : "s"} behind ${up}. Pull first:\n  git -C ${shortPath(repo)} pull`);
}

/**
 * After changing an install: offer to commit its folder and push, so the others see the change. In a
 * repo of its own (the installs repo) it pushes; inside a bigger repo (the team's Terraform repo) it
 * only commits, since changes there go through the team's own pull requests.
 */
export async function offerCommit(paths: string[], message: string, opts: { remove?: boolean } = {}) {
  const repo = await top(paths[0]!);
  if (!repo) {
    const folder = installsRoot(paths[0]!) ?? paths[0]!;
    warn(`${shortPath(folder)} isn't in a git repo, so this change has no history and nobody else can see it.`);
    say(`  Make it one and add a private remote: ${bold(`git -C ${shortPath(folder)} init`)}, then ${bold("git remote add origin <url>")} and push.`);
    return;
  }
  const root = installsRoot(paths[0]!);
  const shared = !!root && realpathSync(root) !== realpathSync(repo);
  // git names the repo by its real path: compare like with like when a folder is reached through a symlink.
  const rel = paths.map((p) => relative(repo, existsSync(p) ? realpathSync(p) : p) || ".");
  // -f: the install is gone, so its folder goes even if it was staged and never committed (an install
  // whose commit was declined), which plain `git rm` refuses.
  await git(repo, opts.remove ? ["rm", "-r", "-f", "-q", "--ignore-unmatch", "--", ...rel] : ["add", "-A", "--", ...rel]);
  const staged = (await git(repo, ["diff", "--cached", "--name-only", "--", ...rel])).trim();
  if (!staged) return;
  const up = shared ? null : await upstream(repo);
  // No terminal (CI, or an AI agent running the command): the change is made, so don't fail asking.
  // Leave it staged and say how to commit it, so the caller sees success and the next step.
  if (!process.stdin.isTTY) {
    warn(`Left uncommitted in ${shortPath(repo)} (no terminal to ask). Commit it so others running Kuriko see the change:`);
    say(`  ${bold(`git -C ${shortPath(repo)} commit -m ${JSON.stringify(message)} -- ${rel.join(" ")}`)}${up ? ` && git -C ${shortPath(repo)} push` : ""}`);
    return;
  }
  if (!(await confirm(`\nCommit this to ${shared ? `${basename(repo)} (on ${await branch(repo)})` : "the installs repo"}${up ? ` and push to ${up}` : ""}?`, true))) {
    warn(`Left uncommitted in ${shortPath(repo)}. Commit it so others running Kuriko see the change.`);
    return;
  }
  await git(repo, ["commit", "-q", "-m", message, "--", ...rel]);
  if (up) {
    await spinning("Pushing", () => git(repo, ["push", "-q"]));
    done(`Committed and pushed: ${message}`);
  } else if (shared) {
    done(`Committed: ${message}`);
    say(`  Push it and open a pull request as you usually would, so it's reviewed with the rest of ${basename(repo)}.`);
  } else {
    done(`Committed: ${message}`);
    say(`  (no remote to push to; add one so others can pull it: ${bold(`git -C ${shortPath(repo)} remote add origin <url>`)})`);
  }
}

/**
 * Where `to` stands relative to `from`, by the Kuriko checkout's git history. Versions are commits
 * (a -dirty-… suffix is a local build of that commit).
 */
export async function versionOrder(repoDir: string, from: string, to: string): Promise<"same" | "forward" | "backward" | "unknown"> {
  const c = (v: string) => v.replace(/-dirty-.*$/, "");
  if (c(from) === c(to)) return "same";
  const isAncestor = async (a: string, b: string) => {
    try {
      await git(repoDir, ["merge-base", "--is-ancestor", c(a), c(b)]);
      return true;
    } catch {
      return false;
    }
  };
  if (await isAncestor(from, to)) return "forward";
  if (await isAncestor(to, from)) return "backward";
  if (await sameFilesAncestor(repoDir, from, to)) return "forward";
  return "unknown";
}

/**
 * The commit in `to`'s history with exactly `from`'s files, when `from` itself isn't there: an install
 * built from a commit that was later amended or rebased. Upgrading from it is upgrading from that commit.
 */
export async function sameFilesAncestor(repoDir: string, from: string, to: string): Promise<string | null> {
  const c = (v: string) => v.replace(/-dirty-.*$/, "");
  if (from !== c(from)) return null; // a dirty build's files aren't in any commit
  try {
    const tree = (await git(repoDir, ["rev-parse", `${c(from)}^{tree}`])).trim();
    const line = (await git(repoDir, ["log", "--format=%H %T", "-n", "1000", c(to)])).split("\n").find((l) => l.endsWith(` ${tree}`));
    return line ? line.split(" ")[0]!.slice(0, from.length) : null;
  } catch {
    return null;
  }
}
