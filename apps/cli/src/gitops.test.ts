import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { offerCommit, sameFilesAncestor, versionOrder } from "./gitops.ts";
import { MARKER, installsRoot, requireInstallsRoot } from "./installs.ts";

test("versions are ordered by git history; going backwards or off-history is caught", async () => {
  const repo = mkdtempSync(join(tmpdir(), "kuriko-git-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  const commit = (m: string) => (git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", m), git("rev-parse", "--short", "HEAD"));
  const a = commit("a");
  const b = commit("b");
  assert.equal(await versionOrder(repo, a, b), "forward");
  assert.equal(await versionOrder(repo, b, a), "backward");
  assert.equal(await versionOrder(repo, b, b), "same");
  assert.equal(await versionOrder(repo, `${b}-dirty-abc`, b), "same", "a dirty build is its commit");
  assert.equal(await versionOrder(repo, "deadbee", b), "unknown");
});

test("an install built from a commit later amended upgrades from the commit with its files; different files stay unknown", async () => {
  const repo = mkdtempSync(join(tmpdir(), "kuriko-git-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  const commit = (m: string, file?: string, ...flags: string[]) => {
    if (file) writeFileSync(join(repo, file), m), git("add", file);
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", ...flags, "-m", m);
    return git("rev-parse", "--short", "HEAD");
  };
  git("init", "-q");
  commit("base", "a.txt");
  const built = commit("reads", "b.txt");
  const amended = commit("reads, reworded", undefined, "--amend");
  const head = commit("later", "c.txt");
  assert.equal(await sameFilesAncestor(repo, built, head), amended);
  assert.equal(await versionOrder(repo, built, head), "forward");

  git("checkout", "-q", "-b", "other", `${amended}~1`);
  const elsewhere = commit("different", "d.txt");
  git("checkout", "-q", "-");
  assert.equal(await versionOrder(repo, elsewhere, head), "unknown", "a commit whose files aren't in the history is still refused");
  assert.equal(await sameFilesAncestor(repo, `${built}-dirty-x`, head), null);
});

test("the installs repo is found from inside it, from $KURIKO_INSTALLS, or not at all", () => {
  const repo = mkdtempSync(join(tmpdir(), "installs-"));
  writeFileSync(join(repo, MARKER), "{}");
  mkdirSync(join(repo, "acme", "deep"), { recursive: true });
  assert.equal(installsRoot(join(repo, "acme", "deep"), {}), repo);
  const elsewhere = mkdtempSync(join(tmpdir(), "elsewhere-"));
  assert.equal(installsRoot(elsewhere, { KURIKO_INSTALLS: repo }), repo);
  // From anywhere (a CLI installed from npm has no checkout beside it), --dir names it too.
  assert.equal(requireInstallsRoot(elsewhere, join(repo, "acme")), repo);
  assert.equal(installsRoot(elsewhere, { KURIKO_INSTALLS: elsewhere }) === elsewhere, false, "a folder without the marker isn't one");
});

test("destroy removes an install folder that was staged but never committed", async () => {
  const repo = mkdtempSync(join(tmpdir(), "installs-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(repo, MARKER), "{}");
  mkdirSync(join(repo, "acme"));
  writeFileSync(join(repo, "acme", "main.tf"), "# acme");
  git("add", "-A"); // install offered a commit and was told no: the folder is staged, with no commit
  await offerCommit([join(repo, "acme")], "Destroy acme", { remove: true });
  assert.equal(existsSync(join(repo, "acme", "main.tf")), false);
  assert.equal(git("status", "--short", "--", "acme"), "");
});
