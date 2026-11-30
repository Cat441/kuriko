import "server-only";
import { execFileSync } from "node:child_process";
import { env } from "./env.ts";

// The version admin pages show. On an install it's KURIKO_VERSION (the web image's tag). Running from
// source (npm run dev:web, npm run try) nothing sets that, so outside production it's the checkout's
// commit instead, as a development build's tag would be. For showing only: the usage report reads
// env.version, never this, so a local run never looks like a release.

let local: string | null | undefined;

export function shownVersion(): string | null {
  if (env.version) return env.version;
  if (process.env.NODE_ENV === "production") return null;
  local ??= gitCommit();
  return local;
}

/** The checked-out commit, with -dirty-local when there are uncommitted changes; null without git. */
function gitCommit(): string | null {
  try {
    const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim();
    const commit = git("rev-parse", "--short", "HEAD");
    return git("status", "--porcelain") ? `${commit}-dirty-local` : commit;
  } catch {
    return null;
  }
}
