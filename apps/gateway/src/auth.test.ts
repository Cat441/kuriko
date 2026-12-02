import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { createVerifier, type OidcConfig } from "./auth.ts";

// A stand-in IdP: its discovery document and signing keys, counting how often they're fetched.
// Keycloak (test/integration) only ever issues good tokens; these are the ones it won't.
const idpKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = (k: KeyObject, extra: Record<string, unknown>) => ({ ...k.export({ format: "jwk" }), ...extra });

let server: Server;
let issuer: string;
let fetches = { discovery: 0, jwks: 0 };
let discoveryIssuer: string | undefined;
let jwks: unknown[] = [];
let jwksDelayMs = 0;
let jwksStatus = 200;

before(async () => {
  server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/.well-known/openid-configuration") {
      fetches.discovery++;
      res.end(JSON.stringify({ issuer: discoveryIssuer ?? issuer, jwks_uri: `${issuer}/jwks` }));
    } else if (req.url === "/jwks") {
      fetches.jwks++;
      res.statusCode = jwksStatus;
      const body = JSON.stringify({ keys: jwks });
      setTimeout(() => res.end(body), jwksDelayMs);
    } else res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

/** A fresh verifier (its own key cache) against the stand-in IdP, with its keys reset. */
function verifier(cfg: Partial<OidcConfig> = {}) {
  fetches = { discovery: 0, jwks: 0 };
  discoveryIssuer = undefined;
  jwksDelayMs = 0;
  jwksStatus = 200;
  jwks = [jwk(idpKey.publicKey, { kid: "k1", use: "sig", alg: "RS256" })];
  return createVerifier({ issuer, audience: "kuriko-gateway", groupsClaim: "groups", ...cfg });
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);
function token(payload: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key: KeyObject = idpKey.privateKey) {
  const h = b64({ alg: "RS256", kid: "k1", typ: "at+jwt", ...header });
  const p = b64({ iss: issuer, aud: "kuriko-gateway", sub: "u-1", email: "ana@acme.com", exp: now() + 300, groups: ["sales"], ...payload });
  return `${h}.${p}.${sign("RSA-SHA256", Buffer.from(`${h}.${p}`), key).toString("base64url")}`;
}
const refused = (p: Promise<unknown>, message: string) => assert.rejects(p, { name: "AuthError", message });

test("a good token says who the person is, and nothing it doesn't carry", async () => {
  const v = verifier();
  assert.deepEqual(await v(token({ name: "Ana Ruiz" })), { email: "ana@acme.com", name: "Ana Ruiz", idpGroups: ["sales"], subject: "u-1" });
  // No name: the email stands in. No groups claim: no groups. A pass names its one tool.
  assert.deepEqual(await v(token({ groups: undefined, kuriko_tool: "crm" })), { email: "ana@acme.com", name: "ana@acme.com", idpGroups: [], subject: "u-1", tool: "crm" });
  assert.deepEqual((await v(token({ name: 7, kuriko_tool: 7 }))).name, "ana@acme.com", "claims of the wrong type are ignored, not trusted");
  assert.equal("tool" in (await v(token({ kuriko_tool: 7 }))), false);
});

test("the token can't choose how it's verified: RS256 with a key id, signed by the IdP's key", async () => {
  const v = verifier();
  await refused(v(token({}, { alg: "none" })), "unsupported token");
  await refused(v(token({}, { alg: "HS256" })), "unsupported token");
  await refused(v(token({}, { kid: undefined })), "unsupported token");
  await refused(v(token({}, {}, otherKey.privateKey)), "bad signature");
  // A changed payload under the original signature.
  const [h, , s] = token().split(".");
  await refused(v(`${h}.${b64({ iss: issuer, aud: "kuriko-gateway", sub: "u-1", email: "boss@acme.com", exp: now() + 300 })}.${s}`), "bad signature");
  await refused(v(token({}, { kid: "nobody-has-this" })), "bad signature");
});

test("anything that isn't a JWT is refused as malformed", async () => {
  const v = verifier();
  for (const t of ["", "abc", "a.b", "a.b.c.d", `${b64({ alg: "RS256" })}.not-json.sig`, "!!!.???.sig"]) await refused(v(t), "malformed token");
});

test("issuer and audience must be exactly this install's", async () => {
  const v = verifier();
  await refused(v(token({ iss: `${issuer}/other-realm` })), "wrong issuer");
  await refused(v(token({ iss: undefined })), "wrong issuer");
  await refused(v(token({ aud: "another-app" })), "wrong audience");
  await refused(v(token({ aud: undefined })), "wrong audience");
  assert.equal((await v(token({ aud: ["another-app", "kuriko-gateway"] }))).email, "ana@acme.com", "one of several audiences is enough");
});

test("time: expired and not-yet-valid tokens are refused, allowing a minute of clock skew", async () => {
  const v = verifier();
  await refused(v(token({ exp: now() - 120 })), "expired");
  await refused(v(token({ exp: undefined })), "expired");
  await refused(v(token({ exp: String(now() + 300) })), "expired");
  assert.ok(await v(token({ exp: now() - 30 })), "within the skew");
  await refused(v(token({ nbf: now() + 120 })), "not yet valid");
  assert.ok(await v(token({ nbf: now() + 30 })), "within the skew");
});

test("only access tokens, when the install asks for them by type", async () => {
  const v = verifier({ requireTyp: "at+jwt" });
  assert.ok(await v(token({}, { typ: "AT+JWT" })), "the type in any case");
  await refused(v(token({}, { typ: "JWT" })), "not an access token");
  await refused(v(token({}, { typ: undefined })), "not an access token");
  assert.ok(await verifier()(token({}, { typ: "JWT" })), "not asked: any type");
});

test("a person needs a subject and a verified email at one of the company's domains", async () => {
  const v = verifier({ emailDomains: ["acme.com"] });
  await refused(v(token({ sub: undefined })), "token has no subject");
  await refused(v(token({ sub: "" })), "token has no subject");
  await refused(v(token({ sub: 1 })), "token has no subject");
  await refused(v(token({ email: undefined })), "token has no email");
  await refused(v(token({ email: "" })), "token has no email");
  await refused(v(token({ email_verified: false })), "email not verified");
  assert.ok(await v(token({ email_verified: true })));
  assert.ok(await v(token({})), "an IdP that doesn't send email_verified");
  await refused(v(token({ email: "guest@partner.com" })), "not one of this company's accounts");
  assert.ok(await verifier()(token({ email: "guest@partner.com" })), "no domains set (tests and the local stack): anyone");
});

test("groups must be a list of strings, from the claim the install names", async () => {
  const v = verifier({ groupsClaim: "roles" });
  assert.deepEqual((await v(token({ roles: ["kuriko-admins"], groups: ["ignored"] }))).idpGroups, ["kuriko-admins"]);
  await refused(v(token({ roles: "kuriko-admins" })), "malformed groups claim");
  await refused(v(token({ roles: ["ok", 7] })), "malformed groups claim");
  await refused(v(token({ roles: [{ name: "kuriko-admins" }] })), "malformed groups claim");
  for (const odd of ["", 0, false]) await refused(v(token({ roles: odd })), "malformed groups claim");
  assert.deepEqual((await v(token({ roles: null }))).idpGroups, [], "null: no groups");
});

test("keys: only RSA signing keys with ids are used", async () => {
  const v = verifier();
  jwks = [
    jwk(idpKey.publicKey, { kid: "enc", use: "enc" }),
    jwk(idpKey.publicKey, { use: "sig" }),
    jwk(idpKey.publicKey, { kid: "no-use" }),
  ];
  await refused(v(token({}, { kid: "enc" })), "bad signature");
  assert.ok(await v(token({}, { kid: "no-use" })), "a key without `use` is a signing key");
});

test("keys come from the issuer's discovery document, which must name the same issuer", async () => {
  const v = verifier();
  discoveryIssuer = "https://evil.example";
  await assert.rejects(v(token()), /IdP reports issuer https:\/\/evil\.example/);
});

test("with a JWKS address set, discovery is skipped, but tokens must still carry the issuer", async () => {
  const v = verifier({ jwksUrl: `${issuer}/jwks`, issuer: "https://login.acme.com" });
  await refused(v(token()), "wrong issuer");
  assert.ok(await v(token({ iss: "https://login.acme.com" })));
  assert.deepEqual(fetches, { discovery: 0, jwks: 1 });
});

test("made-up key ids can't make the gateway hammer the IdP: at most one fetch every 30 seconds", async () => {
  const v = verifier();
  assert.ok(await v(token()));
  assert.deepEqual(fetches, { discovery: 1, jwks: 1 });
  for (let i = 0; i < 5; i++) await refused(v(token({}, { kid: `made-up-${i}` })), "bad signature");
  assert.ok(await v(token()), "known keys keep working");
  assert.deepEqual(fetches, { discovery: 1, jwks: 1 });
});

test("requests that arrive while the keys are being fetched wait for them, on one fetch", async () => {
  const v = verifier();
  jwksDelayMs = 100;
  const people = await Promise.all(Array.from({ length: 5 }, () => v(token())));
  assert.deepEqual(people.map((p) => p.email), Array(5).fill("ana@acme.com"));
  assert.deepEqual(fetches, { discovery: 1, jwks: 1 });
});

test("a failed fetch of the keys is tried again soon, not on every request", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const v = verifier();
  jwksStatus = 503;
  await assert.rejects(v(token()), /signing keys answered 503/);
  jwksStatus = 200;
  await refused(v(token()), "bad signature");
  assert.equal(fetches.jwks, 1, "still limited just after a failure");
  t.mock.timers.tick(1_000);
  assert.equal((await v(token())).email, "ana@acme.com");
  assert.equal(fetches.jwks, 2);
  // Once the keys are here, made-up key ids still wait the full time.
  t.mock.timers.tick(29_000);
  await refused(v(token({}, { kid: "made-up" })), "bad signature");
  assert.equal(fetches.jwks, 2);
});
