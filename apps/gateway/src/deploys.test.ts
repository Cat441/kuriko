// deploy_tool's upload commands: the POSIX one as before, and one for Windows PowerShell (#23).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { uploadCommands } from "./deploys.ts";

const url = "https://storage.example/upload/t-1.tgz?X-Goog-Signature=ab%2Fc&X-Goog-Expires=900";
const headers = { "content-type": "application/gzip" };

test("both commands upload to the whole URL, & and all", () => {
  const { command, powershell } = uploadCommands("d-1", url, headers);
  for (const c of [command, powershell]) assert.ok(c.includes(`'${url}'`), c);
});

test("both leave out dependencies, git history and secrets", () => {
  const { command, powershell } = uploadCommands("d-1", url, headers);
  for (const c of [command, powershell]) for (const e of ["node_modules", ".git", ".next", ".env*"]) assert.ok(c.includes(`--exclude='${e}'`), `${e} in ${c}`);
});

test("the PowerShell command works in Windows PowerShell 5.1", () => {
  const { powershell } = uploadCommands("d-1", url, headers);
  assert.doesNotMatch(powershell, /&&/); // PowerShell 7+ only
  assert.doesNotMatch(powershell, /(^|[\s;{])curl\s/); // curl is Invoke-WebRequest there
  assert.match(powershell, /tar\.exe /);
  assert.doesNotMatch(powershell, /COPYFILE_DISABLE/);
});

test("both send the headers the cloud asks for", () => {
  const { command, powershell } = uploadCommands("d-1", url, { "content-type": "application/gzip", "x-ms-blob-type": "BlockBlob" });
  for (const c of [command, powershell]) {
    assert.ok(c.includes("-H 'content-type: application/gzip'"), c);
    assert.ok(c.includes("-H 'x-ms-blob-type: BlockBlob'"), c);
  }
});

test("a * in a header reaches curl as it is, never as the folder's files", () => {
  // S3's create-once header is "If-None-Match: *": in single quotes, no shell expands it.
  const dir = mkdtempSync(join(tmpdir(), "kuriko-cmd-"));
  try {
    mkdirSync(join(dir, "tool"));
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "tool", "Dockerfile"), "FROM scratch\n");
    writeFileSync(join(dir, "bin", "curl"), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > "${join(dir, "args")}"\n`, { mode: 0o755 });
    const { command } = uploadCommands("d-1", url, { "content-type": "application/gzip", "if-none-match": "*" });
    execFileSync("sh", ["-c", command], { cwd: join(dir, "tool"), env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, TMPDIR: dir } });
    assert.ok(readFileSync(join(dir, "args"), "utf8").split("\n").includes("if-none-match: *"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a header that could break out of its quotes is refused, not written into the command", () => {
  const bads: Record<string, string>[] = [{ "x-a": "b'; rm -rf ~; '" }, { "x-a": "$(id)" }, { "x a": "b" }, { "x-a": "b\nc" }];
  for (const bad of bads)
    assert.throws(() => uploadCommands("d-1", url, bad), /not safe in a shell command/, JSON.stringify(bad));
});

test("the archive leaves out files' extended attributes, which Azure's builder can't unpack", () => {
  // Runs the real command in a folder, with a curl that keeps the archive instead of uploading it.
  const dir = mkdtempSync(join(tmpdir(), "kuriko-cmd-"));
  try {
    mkdirSync(join(dir, "tool"));
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "tool", "Dockerfile"), "FROM scratch\n");
    // macOS gives new files com.apple.provenance; add one of our own where the platform lets us.
    try {
      execFileSync("xattr", ["-w", "com.example.kuriko", "x", join(dir, "tool", "Dockerfile")], { stdio: "ignore" });
    } catch {
      try {
        execFileSync("setfattr", ["-n", "user.kuriko", "-v", "x", join(dir, "tool", "Dockerfile")], { stdio: "ignore" });
      } catch {}
    }
    writeFileSync(join(dir, "bin", "curl"), `#!/bin/sh\nwhile [ "$1" != "--upload-file" ]; do shift; done\ncp "$2" "${join(dir, "sent.tgz")}"\n`, { mode: 0o755 });
    const { command } = uploadCommands("d-1", url, headers);
    execFileSync("sh", ["-c", command], { cwd: join(dir, "tool"), env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, TMPDIR: dir } });
    const tar = gunzipSync(readFileSync(join(dir, "sent.tgz"))).toString("latin1");
    assert.match(tar, /Dockerfile/);
    assert.doesNotMatch(tar, /xattr|PaxHeader|provenance|kuriko\.x|user\.kuriko/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
