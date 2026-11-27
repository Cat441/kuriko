import { test } from "node:test";
import assert from "node:assert/strict";
import { createCookieGetter, getCookies } from "better-auth/cookies";
import { cookieSettings } from "./host-cookies.ts";

/** What browsers require of a __Host- cookie; one that breaks any rule is silently dropped. */
function assertHostCookie(c: { name: string; attributes: { secure?: boolean; path?: string; domain?: string } }) {
  assert.ok(c.name.startsWith("__Host-"), `${c.name} must start with __Host-`);
  assert.equal(c.attributes.secure, true, `${c.name} must be Secure`);
  assert.equal(c.attributes.path, "/", `${c.name} must have Path=/`);
  assert.equal(c.attributes.domain, undefined, `${c.name} must have no Domain`);
}

test("over https, every cookie Better Auth makes is a valid __Host- cookie", () => {
  const options = { baseURL: "https://kuriko.example.com", ...cookieSettings("https://kuriko.example.com") };
  const cookies = getCookies(options as never);
  for (const c of Object.values(cookies)) assertHostCookie(c);
  assert.equal(cookies.sessionToken.name, "__Host-kuriko.session_token");
  // Sign-in round trips (SSO, OAuth) make theirs the same way, with only maxAge overridden.
  const make = createCookieGetter(options as never);
  for (const name of ["state", "oauth_state"]) assertHostCookie(make(name, { maxAge: 600 }));
});

test("plain http (the local stack) keeps Better Auth's defaults, since it can't carry __Host- cookies", () => {
  const cookies = getCookies({ baseURL: "http://localhost:3000", ...cookieSettings("http://localhost:3000") } as never);
  assert.equal(cookies.sessionToken.name, "better-auth.session_token");
});
