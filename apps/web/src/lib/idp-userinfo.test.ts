import { test } from "node:test";
import assert from "node:assert/strict";
import { personFromIdToken } from "./idp-userinfo.ts";

test("Entra and Cognito people come from the ID token, which has their groups", () => {
  assert.equal(personFromIdToken("https://login.microsoftonline.com/00000000-0000-0000-0000-000000000000/v2.0"), true);
  assert.equal(personFromIdToken("https://cognito-idp.eu-west-2.amazonaws.com/eu-west-2_AbCdEf123"), true);
});

test("other IdPs, and look-alike hosts, use userinfo as usual", () => {
  for (const issuer of [
    "https://accounts.google.com",
    "https://acme.okta.com/oauth2/default",
    "http://localhost:8080/realms/kuriko",
    "https://cognito-idp.eu-west-2.amazonaws.com.evil.example/eu-west-2_x",
    "https://evil-cognito-idp.eu-west-2.amazonaws.com/x",
  ])
    assert.equal(personFromIdToken(issuer), false, issuer);
});
