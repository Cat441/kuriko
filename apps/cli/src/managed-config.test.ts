import { test } from "node:test";
import assert from "node:assert/strict";
import { idpConfig, isIssuer, isOidcClientId, isProjectId, renderMain, urls, type Answers } from "./config.ts";
import { atDomains, customerSlug, isTokenGroup, managedProjectId, managedProjectName, parseDomains, parseManagedSettings, renderSetupSheet } from "./managed-config.ts";

const okta: Answers = {
  host: "gcp",
  sso: "oidc",
  idp: { provider: "okta", issuer: "https://acme.okta.com", groupsClaim: "groups" },
  managed: { name: "Acme", contact: "it@acme.com", operator: "ops@kuriko.dev" },
  project: "km-acme-0042",
  region: "europe-west2",
  domain: "acme.com,acme.co.uk",
  adminEmail: "it@acme.com",
  adminsGroup: "kuriko-admins",
  buildersGroup: "kuriko-builders",
  dbInstanceName: "kuriko",
  idpClientId: "0oa1b2c3d4",
};
const u = urls(okta, "123456");

test("customer names become short slugs and valid project IDs", () => {
  assert.equal(customerSlug("Acme Corp."), "acme-corp");
  assert.equal(customerSlug("Société Générale"), "societe-generale");
  assert.equal(customerSlug("  The Very Long Customer Name Limited  "), "the-very-long-cust");
  assert.equal(customerSlug("37signals"), "c-37signals");
  for (const name of ["Acme Corp.", "Société Générale", "The Very Long Customer Name Limited", "37signals", "a-"]) {
    const id = managedProjectId(customerSlug(name), 7);
    assert.ok(isProjectId(id), `${id} is a project ID`);
    assert.ok(id.length <= 30);
  }
  assert.equal(managedProjectId("acme", 7), "km-acme-0007");
});

test("project display names use only what Google allows", () => {
  assert.equal(managedProjectName("kuriko.dev"), "Kuriko kuriko dev");
  assert.equal(managedProjectName("Société Générale (UK)"), "Kuriko Societe Generale UK");
  assert.equal(managedProjectName("A very long customer name indeed, Ltd."), "Kuriko A very long customer na");
  for (const c of ["kuriko.dev", "Acme · Corp", "O'Brien & Sons!", "株式会社"]) {
    const n = managedProjectName(c);
    assert.match(n, /^[A-Za-z0-9 '!-]{4,30}$/, n);
  }
});

test("email domains: lowercased, deduplicated, all valid or none", () => {
  assert.deepEqual(parseDomains("Acme.com, acme.co.uk acme.com"), ["acme.com", "acme.co.uk"]);
  assert.equal(parseDomains(""), null);
  assert.equal(parseDomains("acme.com, not a domain"), null);
  assert.equal(parseDomains("acme"), null);
  assert.ok(atDomains("Ana@ACME.com", ["acme.com"]));
  assert.equal(atDomains("ana@evil-acme.com", ["acme.com"]), false);
});

test("managed settings must name an org, a folder and a billing account", () => {
  assert.deepEqual(parseManagedSettings('{"org":"123","folder":"456","billing":"0A1B2C-3D4E5F-6A7B8C","extra":1}'), { org: "123", folder: "456", billing: "0A1B2C-3D4E5F-6A7B8C" });
  assert.throws(() => parseManagedSettings('{"org":"123","folder":"folders/456","billing":"0A1B2C-3D4E5F-6A7B8C"}'), /folder/);
  assert.throws(() => parseManagedSettings('{"org":"123","folder":"456"}'), /billing/);
});

test("issuers, client IDs and token groups are checked before they reach config", () => {
  assert.ok(isIssuer("https://acme.okta.com"));
  assert.ok(isIssuer("https://login.microsoftonline.com/0d9a-11/v2.0"));
  assert.equal(isIssuer("http://acme.okta.com"), false);
  assert.equal(isIssuer("https://acme.okta.com?x=1"), false);
  assert.equal(isIssuer("https://user:pw@acme.okta.com"), false);
  assert.ok(isOidcClientId("0oa1b2c3d4"));
  assert.ok(isOidcClientId("8f2c1a0e-4b5d-4e6f-9a1b-2c3d4e5f6a7b"));
  assert.equal(isOidcClientId('x" + y'), false);
  assert.ok(isTokenGroup("Kuriko Admins"));
  assert.ok(isTokenGroup("1b2c3d4e-0000-0000-0000-000000000000"));
  assert.equal(isTokenGroup(" padded"), false);
  assert.equal(isTokenGroup('a"b'), false);
});

test("an OIDC install's Terraform takes groups from the token, never Workspace", () => {
  assert.deepEqual(idpConfig(okta), { issuer: "https://acme.okta.com", domain: "acme.com,acme.co.uk", groupsSource: "token", groupsClaim: "groups" });
  const main = renderMain(okta, "../../infra/terraform/gcp", "km-acme-0042-tfstate");
  assert.match(main, /issuer\s+= "https:\/\/acme\.okta\.com"/);
  assert.match(main, /groups_source = "token"/);
  assert.match(main, /groups_claim\s+= "groups"/);
  assert.match(main, /domain\s+= "acme\.com,acme\.co\.uk"/);
  assert.match(main, /\(Acme, run by Kuriko\), written by `kuriko managed`/);
  assert.doesNotMatch(main, /google-workspace|accounts\.google\.com/);
  // A Workspace install is unchanged, with or without sso in its answers.
  const ws = renderMain({ ...okta, sso: undefined, idp: undefined, managed: undefined }, "m", "b");
  assert.match(ws, /issuer\s+= "https:\/\/accounts\.google\.com"/);
  assert.match(ws, /groups_source = "google-workspace"/);
  assert.doesNotMatch(ws, /groups_claim/);
  assert.throws(() => idpConfig({ ...okta, idp: undefined }), /which provider/);
});

test("the setup sheet tells the customer's IT exactly what to do, with no secrets", () => {
  const sheet = renderSetupSheet(okta, u);
  assert.match(sheet, /# Setting up Kuriko for Acme/);
  assert.ok(sheet.includes(u.redirect), "has the redirect URI");
  assert.ok(sheet.includes(u.web) && sheet.includes(u.mcp));
  assert.match(sheet, /Okta Admin Console/);
  assert.match(sheet, /acme\.com, acme\.co\.uk/);
  assert.match(sheet, /\*\*kuriko-admins\*\*/);
  assert.match(sheet, /never in email or chat/);
  assert.doesNotMatch(sheet, /0oa1b2c3d4/, "the client ID is theirs to send, not ours to echo back");

  const entra = renderSetupSheet({ ...okta, idp: { provider: "entra", issuer: "", groupsClaim: "groups" } }, u);
  assert.match(entra, /App registrations/);
  assert.match(entra, /Object ID/);

  const ws = renderSetupSheet({ ...okta, sso: "google-workspace", idp: undefined, adminsGroup: "kuriko-admins@acme.com", buildersGroup: "kuriko-builders@acme.com" }, u);
  assert.match(ws, /Groups Reader/);
  assert.ok(ws.includes(u.webServiceAccount));
  assert.doesNotMatch(ws, /redirect/i, "Kuriko makes the Google OAuth client itself");

  assert.throws(() => renderSetupSheet({ ...okta, managed: undefined }, u), /managed/);
});
