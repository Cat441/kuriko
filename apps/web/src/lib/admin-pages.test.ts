import { test } from "node:test";
import assert from "node:assert/strict";
import { adminHref, adminTarget } from "./admin-pages.ts";

test("an admin check only ever goes back to an admin page", () => {
  assert.deepEqual(adminTarget("/admin"), { path: "/admin", href: "/admin" });
  assert.deepEqual(adminTarget("/admin/people"), { path: "/admin/people", href: "/admin/people" });
  for (const bad of [null, "", "admin", "/", "/tools/x", "/admin/", "/admin/nope", "//evil.com/admin", "/\\evil.com", "https://evil.com/admin", "/admin/../tools", "/admin%2fpeople"])
    assert.equal(adminTarget(bad), null, String(bad));
});

test("only the parameters a page takes survive, and never an old check", () => {
  assert.equal(adminTarget("/admin/access?as=dan@co.com")!.href, "/admin/access?as=dan%40co.com");
  assert.equal(adminTarget("/admin/access?check=abc&as=dan@co.com&x=1")!.href, "/admin/access?as=dan%40co.com");
  assert.equal(adminTarget("/admin/access?as=<script>")!.href, "/admin/access");
  assert.equal(adminHref("/admin/access", { check: "abc", as: "dan@co.com" }), "/admin/access?as=dan%40co.com");
  assert.equal(adminHref("/admin", { check: ["a", "b"] }), "/admin");
});

test("a parameter named after one of Object's methods is dropped, not kept", () => {
  for (const k of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"])
    assert.deepEqual(adminTarget(`/admin/people?${k}=x`), { path: "/admin/people", href: "/admin/people" }, k);
  assert.deepEqual(adminTarget("/admin/people?constructor=x&as=dan@example.com"), { path: "/admin/people", href: "/admin/people?as=dan%40example.com" });
});
