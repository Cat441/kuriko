import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A kit folder of our own, so this doesn't need the real build.
const dir = mkdtempSync(join(tmpdir(), "kuriko-kit-"));
mkdirSync(join(dir, "1", "chunks"), { recursive: true });
writeFileSync(join(dir, "1", "kit.js"), "export const kit = 1;");
writeFileSync(join(dir, "1", "chunks", "chunk-AB12.js"), "export const c = 1;");
writeFileSync(join(dir, "1", "LICENSES.txt"), "MIT");
writeFileSync(join(dir, "secret.js"), "nope");
process.env.KURIKO_UI_KIT_DIR = dir;
const { isKitPath, serveKit } = await import("./ui-kit.ts");

function get(path: string) {
  const out: { status?: number; headers: Record<string, string>; body: string } = { headers: {}, body: "" };
  const res = {
    writeHead(status: number, headers: Record<string, string> = {}) { out.status = status; out.headers = headers; return this; },
    end(body?: string | Buffer) { out.body = body ? String(body) : ""; },
  };
  serveKit(res as never, path);
  return out;
}

test("the kit's files are served once and for all: a version never changes", () => {
  const kit = get("ui/1/kit.js");
  assert.equal(kit.status, 200);
  assert.equal(kit.body, "export const kit = 1;");
  assert.equal(kit.headers["content-type"], "text/javascript; charset=utf-8");
  assert.equal(kit.headers["cache-control"], "public, max-age=31536000, immutable");
  assert.equal(kit.headers["x-content-type-options"], "nosniff");
  assert.equal(get("ui/1/chunks/chunk-AB12.js").status, 200);
  assert.equal(get("ui/1/LICENSES.txt").headers["content-type"], "text/plain; charset=utf-8");
});

test("nothing outside a version's folder, and nothing it doesn't have", () => {
  for (const path of ["ui/1/../secret.js", "ui/../secret.js", "ui/secret.js", "ui/0/kit.js", "ui/1/kit.html", "ui/1/a/b/c.js", "ui/1/%2e%2e/secret.js", "ui/1/missing.js"]) {
    assert.equal(get(path).status, 404, path);
  }
  assert.match(get("ui/2/kit.js").body, /isn't built/, "a version that isn't there says how to build it");
  assert.ok(isKitPath("ui/1/kit.js"));
  assert.ok(!isKitPath("ui.css"));
});
