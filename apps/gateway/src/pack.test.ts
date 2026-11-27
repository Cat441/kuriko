import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builderFiles, MAX_SOURCE_BYTES, MAX_UNPACKED_BYTES, PackError, prepare, tarGz, untarGz } from "./pack.ts";

const file = (path: string, text: string) => ({ path, content: Buffer.from(text) });

test("files become an archive that tar unpacks exactly, long paths included", () => {
  const long = `${"deep/".repeat(25)}app.js`; // over tar's 100-character name field
  const files = prepare([file("Dockerfile", "FROM node:24-slim\n"), file("./server.js", "// hi ü\n"), file(long, "x".repeat(1500))]);
  const dir = mkdtempSync(join(tmpdir(), "kuriko-pack-"));
  try {
    writeFileSync(join(dir, "src.tgz"), tarGz(files));
    execFileSync("tar", ["-xzf", "src.tgz"], { cwd: dir });
    assert.equal(readFileSync(join(dir, "server.js"), "utf8"), "// hi ü\n");
    assert.equal(readFileSync(join(dir, long), "utf8"), "x".repeat(1500));
    assert.equal(readFileSync(join(dir, "Dockerfile"), "utf8"), "FROM node:24-slim\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paths that could escape the folder, duplicates and oversize uploads are refused", () => {
  for (const bad of ["../x", "a/../../x", "/etc/passwd", "a//", "dir/"]) assert.throws(() => prepare([file(bad, "x"), file("index.html", "")]), PackError, bad);
  assert.throws(() => prepare([file("index.html", "a"), file("./index.html", "b")]), /listed twice/);
  assert.throws(() => prepare([file("index.html", "x".repeat(3_200_000))]), /limit is 3 MB/);
  assert.throws(() => prepare([file("app.js", "")]), /Dockerfile .* or an index.html/);
});

test("a pages-only tool gets a server that serves it under /t/<id>/", async () => {
  const files = prepare([file("index.html", "<h1>Home</h1>"), file("app.js", "export {}"), file("css/site.css", "body{}")]);
  assert.deepEqual(files.map((f) => f.path).sort(), ["Dockerfile", "app.js", "css/site.css", "index.html", "kuriko-static.mjs"]);
  const dir = mkdtempSync(join(tmpdir(), "kuriko-static-"));
  writeFileSync(join(dir, "src.tgz"), tarGz(files));
  execFileSync("tar", ["-xzf", "src.tgz"], { cwd: dir });
  rmSync(join(dir, "src.tgz"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = spawn(process.execPath, ["kuriko-static.mjs"], { cwd: dir, env: { ...process.env, PORT: String(port) }, stdio: "ignore" });
  try {
    const get = async (path: string) => {
      for (let i = 0; i < 50; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { "x-forwarded-prefix": "/t/demo" } });
          return { status: r.status, type: r.headers.get("content-type"), body: await r.text() };
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      throw new Error("server didn't start");
    };
    assert.deepEqual(await get("/t/demo/"), { status: 200, type: "text/html; charset=utf-8", body: "<h1>Home</h1>" });
    assert.equal((await get("/t/demo/app.js")).type, "text/javascript; charset=utf-8");
    assert.equal((await get("/t/demo/css/site.css")).body, "body{}");
    assert.equal((await get("/t/demo/contacts/42")).body, "<h1>Home</h1>"); // app-style route
    assert.equal((await get("/t/demo/Dockerfile")).status, 404);
    assert.equal((await get("/t/demo/kuriko-static.mjs")).status, 404);
    assert.equal((await get("/t/demo/missing.png")).status, 404);
    // Escapes are normalised inside the tool's folder: the main page, never the machine's files.
    assert.equal((await get("/t/demo/%2e%2e/%2e%2e/etc/passwd")).body, "<h1>Home</h1>");
    assert.equal((await get("/t/demo/..%2f..%2fetc%2fpasswd")).status, 404);
  } finally {
    server.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test(".env files are refused at any depth; look-alikes are not", () => {
  for (const bad of [".env", ".env.local", "a/b/.env", ".envrc", ".env/keys"]) assert.throws(() => prepare([file("index.html", ""), file(bad, "K=v")]), /is a \.env file/, bad);
  for (const ok of ["env.js", "my.env", "notes/environment.md"]) assert.doesNotThrow(() => prepare([file("index.html", ""), file(ok, "")]), ok);
});

test("archives read back: ours, and system tar's (./ prefixes, folders, long names)", () => {
  const long = `${"deep/".repeat(25)}app.js`;
  const ours = untarGz(tarGz([file("index.html", "<h1>hi</h1>"), file(long, "x".repeat(1500)), file("img/a.png", "\x89PNG\0")]));
  assert.deepEqual(ours.map((f) => [f.path, f.content.toString()]), [["index.html", "<h1>hi</h1>"], [long, "x".repeat(1500)], ["img/a.png", "\x89PNG\0"]]);

  const dir = mkdtempSync(join(tmpdir(), "kuriko-untar-"));
  try {
    const veryLong = `${"a-rather-long-folder-name/".repeat(8)}file-with-a-long-name.js`; // past ustar's prefix field: pax or GNU names
    execFileSync("mkdir", ["-p", join(dir, "src", veryLong, "..")]);
    writeFileSync(join(dir, "src", "Dockerfile"), "FROM node:24-slim\n");
    writeFileSync(join(dir, "src", veryLong), "// long\n");
    execFileSync("tar", ["-czf", join(dir, "src.tgz"), "-C", join(dir, "src"), "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const files = untarGz(readFileSync(join(dir, "src.tgz")));
    assert.deepEqual(files.map((f) => f.path).sort(), ["Dockerfile", veryLong]);
    assert.equal(files.find((f) => f.path === veryLong)!.content.toString(), "// long\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read back, a pages-only tool is just the builder's files: Kuriko's server and .env files are left out", () => {
  const deployed = untarGz(tarGz(prepare([file("index.html", "<h1>hi</h1>"), file("app.js", "")])));
  assert.deepEqual(deployed.map((f) => f.path).sort(), ["Dockerfile", "app.js", "index.html", "kuriko-static.mjs"]);
  assert.deepEqual(builderFiles(deployed).map((f) => f.path).sort(), ["app.js", "index.html"]);
  // A tool's own Dockerfile and server stay; an old deploy's .env never comes back.
  const own = [file("Dockerfile", "FROM node:24-slim\n"), file("kuriko-static.mjs", "// mine\n"), file(".env", "K=v"), file("sub/.env.local", "K=v")];
  assert.deepEqual(builderFiles(own).map((f) => f.path), ["Dockerfile", "kuriko-static.mjs"]);
});

test("an archive that unpacks to more than the limit is refused, not unpacked into memory", () => {
  // Zeros compress about 1000:1, so this is a small upload that would unpack far past the limit.
  const bomb = tarGz([{ path: "big.bin", content: Buffer.alloc(MAX_UNPACKED_BYTES + 1024) }]);
  assert.ok(bomb.length < MAX_SOURCE_BYTES, "small enough to upload");
  assert.throws(() => untarGz(bomb), PackError);
});
