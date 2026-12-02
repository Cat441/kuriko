// Full browser-style SSO sign-in against the running web app and Keycloak, without a browser.
// Needs `npm run dev:up` and `npm run dev:web`; run with `npm run test:e2e`.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { Jar, WEB, kcAdmin, ssoSignIn } from "./helpers.ts";

async function signIn(username: string, password = "password") {
  const jar = new Jar();
  const landed = await ssoSignIn(jar, { username, password });
  return { jar, landed };
}

async function home(jar: Jar) {
  const res = await jar.fetch(`${WEB}/`);
  return { status: res.status, html: await res.text(), location: res.headers.get("location") };
}

describe("web sign-in via SSO", () => {
  test("signed out: home redirects to sign-in", async () => {
    const r = await home(new Jar());
    assert.ok(r.status >= 300 && r.status < 400 && r.location?.includes("/sign-in"), `got ${r.status} ${r.location}`);
  });

  test("a builder signs in through the IdP and lands home with their role and data access", async () => {
    const { jar, landed } = await signIn("dan");
    assert.equal(new URL(landed.url).origin, WEB, `ended at ${landed.url}`);
    const r = await home(jar);
    assert.equal(r.status, 200);
    assert.match(r.html, /dan@kuriko\.test/);
    assert.match(r.html, /data-testid="role">Builder</);
    assert.match(r.html, /data:sales:read/);
    assert.doesNotMatch(r.html, /data:finance:read/);
  });

  test("a viewer gets Viewer and only their own group", async () => {
    const { jar } = await signIn("priya");
    const r = await home(jar);
    assert.match(r.html, /data-testid="role">Viewer</);
    assert.match(r.html, /data:support:read/);
    assert.doesNotMatch(r.html, /data:sales:read/);
  });

  test("someone signing in for the very first time gets in", async () => {
    // Everyone else here has signed in before. A first sign-in makes the person and their session
    // in one transaction, which the company-accounts check once couldn't see into (0.12.0 to
    // 0.14.0-canary.1 refused every new person as "not your company's account").
    const kc = await kcAdmin();
    const username = `new-${Date.now().toString(36)}`;
    const made = await kc.api("/users", {
      method: "POST",
      body: JSON.stringify({
        username, email: `${username}@kuriko.test`, firstName: "New", lastName: "Person", enabled: true, emailVerified: true,
        credentials: [{ type: "password", value: "password", temporary: false }],
      }),
    });
    assert.equal(made.status, 201, await made.text());
    try {
      const { jar } = await signIn(username);
      const r = await home(jar);
      assert.equal(r.status, 200, `got ${r.status} ${r.location}`);
      assert.match(r.html, new RegExp(`${username}@kuriko\\.test`));
    } finally {
      await kc.api(`/users/${await kc.id("users", username)}`, { method: "DELETE" });
    }
  });

  test("someone whose email the provider says isn't verified is refused, at a first sign-in and at a later one", async () => {
    const kc = await kcAdmin();
    const username = `unverified-${Date.now().toString(36)}`;
    const made = await kc.api("/users", {
      method: "POST",
      body: JSON.stringify({
        username, email: `${username}@kuriko.test`, firstName: "Not", lastName: "Verified", enabled: true, emailVerified: false,
        credentials: [{ type: "password", value: "password", temporary: false }],
      }),
    });
    assert.equal(made.status, 201, await made.text());
    const refused = async () => {
      const { jar } = await signIn(username);
      const r = await home(jar);
      assert.ok(r.status >= 300 && r.location?.includes("/sign-in"));
    };
    try {
      await refused();
      const id = await kc.id("users", username);
      const verified = (emailVerified: boolean) => kc.api(`/users/${id}`, { method: "PUT", body: JSON.stringify({ emailVerified }) });
      await verified(true);
      assert.equal((await home((await signIn(username)).jar)).status, 200);
      await verified(false);
      await refused();
    } finally {
      await kc.api(`/users/${await kc.id("users", username)}`, { method: "DELETE" });
    }
  });

  test("wrong password never creates a session", async () => {
    const { jar } = await signIn("dan", "wrong");
    const r = await home(jar);
    assert.ok(r.status >= 300 && r.location?.includes("/sign-in"));
  });

  test("an IdP group change applies at the next sign-in", async () => {
    const kc = await kcAdmin();
    const user = await kc.id("users", "dan");
    const finance = await kc.id("groups", "finance-team");
    await kc.api(`/users/${user}/groups/${finance}`, { method: "PUT" });
    try {
      const r = await home((await signIn("dan")).jar);
      assert.match(r.html, /data:finance:read/);
    } finally {
      await kc.api(`/users/${user}/groups/${finance}`, { method: "DELETE" });
    }
    const r = await home((await signIn("dan")).jar);
    assert.doesNotMatch(r.html, /data:finance:read/, "removing the IdP group must remove the access");
  });
});
