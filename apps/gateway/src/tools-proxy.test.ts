import { test } from "node:test";
import assert from "node:assert/strict";
import { scopeCookie } from "./tools-proxy.ts";

test("a tool's cookies stay under its own path, without a Domain", () => {
  assert.deepEqual(scopeCookie("theme=dark; Path=/; Domain=example.com; HttpOnly", "/t/hello"), ["theme=dark; Path=/t/hello/; HttpOnly"]);
  assert.deepEqual(scopeCookie("a=1; Path=/t/hello/x", "/t/hello"), ["a=1; Path=/t/hello/x"]);
});

test("a tool can't set Kuriko's cookies, in either form, nor __Host- ones (which need Path=/)", () => {
  for (const c of ["kuriko_pass=x", "KURIKO_PASS=x", "__Host-kuriko_pass=x; Path=/; Secure", "__host-kuriko_preview.hello=d", "__Host-kuriko_connect=s", "__Host-mine=1; Path=/; Secure"])
    assert.deepEqual(scopeCookie(c, "/t/hello"), [], c);
});

test("a tool's __Secure- cookies still work under its path (they only need Secure)", () => {
  assert.deepEqual(scopeCookie("__Secure-session=abc; Path=/; Secure; HttpOnly", "/t/hello"), ["__Secure-session=abc; Path=/t/hello/; Secure; HttpOnly"]);
});
