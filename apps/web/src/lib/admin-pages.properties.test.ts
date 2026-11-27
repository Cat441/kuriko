// Property test: an admin check sends someone back only to an admin page, whatever "to" says.
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { ADMIN_PAGES, adminTarget } from "./admin-pages.ts";

const PATHS = new Set<string>(ADMIN_PAGES.map((p) => p.path));
const tricky = fc.constantFrom("/", "//", "\\", "/admin", "/admin/", "..", "%2f", "%2F", "?", "#", "@", ":", "http:", "evil.com", "/people", "/install", "as=", "&");

test("whatever it's given, the target is an admin page on this site, or nothing", () => {
  fc.assert(
    fc.property(fc.oneof(fc.string(), fc.webUrl(), fc.array(tricky, { maxLength: 6 }).map((a) => a.join(""))), (to) => {
      const t = adminTarget(to);
      if (t === null) return;
      assert.ok(PATHS.has(t.path), t.path);
      assert.ok(t.href === t.path || t.href.startsWith(`${t.path}?`), t.href);
      assert.equal(new URL(t.href, "https://kuriko.example").origin, "https://kuriko.example");
    }),
    { numRuns: 1000 },
  );
});
