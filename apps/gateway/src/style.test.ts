import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unstyledPages } from "./server.ts";

test("pages that link Kuriko's stylesheet get no style note", () => {
  assert.deepEqual(unstyledPages([{ path: "index.html", content: '<link rel="stylesheet" href="./_kuriko/ui.css">' }, { path: "app.js", content: "" }]), {});
  assert.deepEqual(unstyledPages([{ path: "app.js", content: "" }]), {}); // no pages, nothing to say
});

test("pages that don't are named in a note", () => {
  const { style } = unstyledPages([
    { path: "index.html", content: "<h1>Hi</h1>" },
    { path: "admin/index.htm", content: "<p>x</p>" },
    { path: "logo.html", content: "PGh0bWw+", encoding: "base64" }, // binary: not checked
  ]);
  assert.match(style ?? "", /^index\.html, admin\/index\.htm don't link \.\/_kuriko\/ui\.css/);
});

test("the stylesheet documents its classes and defines every token in both themes", () => {
  const css = readFileSync(new URL("./ui.css", import.meta.url), "utf8");
  assert.ok(css.startsWith("@import"), "@import must come first or browsers ignore it");
  for (const cls of [".page", ".card-header", ".badge", ".stat", ".tabs", ".field", ".table-wrap", ".chart"]) assert.ok(css.includes(cls), cls);
  const light = [...css.slice(css.indexOf(":root {"), css.indexOf("@media (prefers-color-scheme: dark)")).matchAll(/(--[a-z0-9-]+):/g)].map((m) => m[1]!);
  const dark = css.slice(css.indexOf(':root[data-theme="dark"]'));
  for (const t of light.filter((t) => !/^--(radius|font-)/.test(t))) assert.ok(dark.includes(t + ":"), `dark theme sets ${t}`);
});
