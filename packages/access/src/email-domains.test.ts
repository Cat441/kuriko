import { test } from "node:test";
import assert from "node:assert/strict";
import { inEmailDomains, isSystemGroup, parseEmailDomains } from "./email-domains.ts";

test("email domains: exact domains only, any case", () => {
  const d = parseEmailDomains(" Acme.com, acme.co.uk ,");
  assert.deepEqual(d, ["acme.com", "acme.co.uk"]);
  assert.ok(inEmailDomains("ana@acme.com", d));
  assert.ok(inEmailDomains("Ana@ACME.com", d));
  assert.ok(inEmailDomains("bo@acme.co.uk", d));
  for (const out of ["guest@partner.com", "x@partners.acme.com", "x@acme.com.evil.io", "x@evilacme.com", "@acme.com", "a@b@acme.com", "a b@acme.com", "acme.com", ""])
    assert.equal(inEmailDomains(out, d), false, out);
});

test("email domains: a malformed or empty setting is refused, not read as allowing anyone", () => {
  assert.throws(() => parseEmailDomains(""), /No email domains/);
  assert.throws(() => parseEmailDomains("acme.com, *"), /Not email domains: \*/);
  assert.throws(() => parseEmailDomains("@acme.com"), /Not email domains/);
});

// One home for this (kuriko groups and the Share panel both use it): it was tested in each of them.
test("Google's own mailbox groups (abuse@, postmaster@, .guest.google copies) are never teams", () => {
  for (const e of ["abuse@acme.com", "Postmaster@acme.com", "abuse@acme.com.guest.google", "sales@co.com.guest.google"]) assert.equal(isSystemGroup(e), true, e);
  for (const e of ["sales@acme.com", "abuse-team@acme.com", "devs@co.com", "guest.google@acme.com"]) assert.equal(isSystemGroup(e), false, e);
});
