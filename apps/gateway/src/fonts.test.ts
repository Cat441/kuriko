import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isFontPath, serveFont } from "./fonts.ts";

function get(path: string) {
  const out: { status?: number; headers: Record<string, string>; body: Buffer } = { headers: {}, body: Buffer.alloc(0) };
  const res = {
    writeHead(status: number, headers: Record<string, string> = {}) { out.status = status; out.headers = headers; return this; },
    end(body?: string | Buffer) { out.body = Buffer.from(body ?? ""); },
  };
  serveFont(res as never, path);
  return out;
}

test("every font the stylesheet names is served from beside it", () => {
  const css = get("fonts/fonts.css");
  assert.equal(css.status, 200);
  assert.equal(css.headers["content-type"], "text/css; charset=utf-8");
  assert.equal(css.headers["cache-control"], "no-cache");
  const names = [...String(css.body).matchAll(/url\(\.\/([^)]+)\)/g)].map((m) => m[1]!);
  assert.ok(names.length > 0);
  for (const name of names) {
    const font = get(`fonts/${name}`);
    assert.equal(font.status, 200, name);
    assert.equal(font.headers["content-type"], "font/woff2");
    assert.equal(font.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.equal(String(font.body.subarray(0, 4)), "wOF2", name);
  }
  for (const family of ["Geist", "Geist Mono"]) assert.ok(String(css.body).includes(`font-family: "${family}";`), family);
});

test("the fonts' licences are served with them", () => {
  for (const name of ["OFL-Geist.txt", "OFL-GeistMono.txt"]) assert.match(String(get(`fonts/${name}`).body), /SIL OPEN FONT LICENSE/);
});

test("nothing but the files in the fonts folder", () => {
  for (const path of ["fonts/", "fonts/../ui.css", "fonts/%2e%2e/ui.css", "fonts/missing.woff2"]) assert.equal(get(path).status, 404, path);
  assert.ok(isFontPath("fonts/fonts.css"));
  assert.ok(!isFontPath("ui.css"));
});

test("ui.css takes its fonts from there, and nowhere outside", () => {
  const ui = readFileSync(new URL("./ui.css", import.meta.url), "utf8");
  assert.match(ui, /^@import url\("\.\/fonts\/fonts\.css"\);/);
  assert.doesNotMatch(ui, /@import url\("https?:/);
});
