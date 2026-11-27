import { test } from "node:test";
import assert from "node:assert/strict";
import { resumeAuthorizeUrl, safeNext } from "./oauth-resume.ts";

test("after signing in, only paths on this site are followed", () => {
  assert.equal(safeNext("/open/hello?to=%2Ft%2Fhello%2F"), "/open/hello?to=%2Ft%2Fhello%2F");
  for (const bad of ["https://evil.test/", "//evil.test/", "/\\evil.test", "\\\\evil.test", "javascript:alert(1)", "", null, undefined])
    assert.equal(safeNext(bad), null, String(bad));
});

test("after SSO, an OAuth sign-in resumes at authorize with the client's request, minus Better Auth's signature and the login prompt", () => {
  const started = new URLSearchParams({
    client_id: "https://claude.ai/oauth/claude-code-client-metadata",
    response_type: "code",
    redirect_uri: "http://localhost:51234/callback",
    code_challenge: "abc",
    code_challenge_method: "S256",
    state: "s1",
    scope: "openid offline_access",
    prompt: "login",
    sig: "forged-or-not",
    exp: "1764000000",
    ba_param: "x",
    error: "login_required",
    error_description: "sign in first",
  });
  const url = resumeAuthorizeUrl(`?${started}`, "/api/auth")!;
  assert.match(url, /^\/api\/auth\/oauth2\/authorize\?/);
  const resumed = new URLSearchParams(url.split("?")[1]);
  assert.deepEqual(Object.fromEntries(resumed), {
    client_id: "https://claude.ai/oauth/claude-code-client-metadata",
    response_type: "code",
    redirect_uri: "http://localhost:51234/callback",
    code_challenge: "abc",
    code_challenge_method: "S256",
    state: "s1",
    scope: "openid offline_access",
  });
  assert.equal(resumeAuthorizeUrl("?client_id=c&response_type=code", "/auth"), "/auth/oauth2/authorize?client_id=c&response_type=code");
});

test("only a request with both a client and a response type is an OAuth sign-in to resume", () => {
  for (const search of ["", "?next=%2Fopen%2Fcrm", "?client_id=c", "?response_type=code", "?sig=x&exp=1"]) assert.equal(resumeAuthorizeUrl(search), null, search);
});
