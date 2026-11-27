// The CLI's free keys (apps/cli/src/keys.ts) against a stand-in for Kuriko's registry that answers its
// API the way the real one does. The "browser" approves the code the CLI shows, as a person would.
// Then: the session kept on disk for this user only, keys made, listed and revoked, a session that
// stops working replaced by signing in again, and the registry's errors passed on as they are.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKey, listKeys, revokeKey, sessionFile, signIn, signOut } from "../../apps/cli/src/keys.ts";

let registry: Server;
let url: string;
let config: string;
let signIns = 0;

// The registry's side: codes waiting for approval, live sessions, and each person's keys.
const codes = new Map<string, { code: string; approved: boolean }>();
const sessions = new Set<string>();
const keys: { name: string; prefix: string; createdAt: string; revokedAt: string | null }[] = [];

before(async () => {
  config = mkdtempSync(join(tmpdir(), "kuriko-keys-"));
  process.env.XDG_CONFIG_HOME = config;
  registry = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const send = (status: number, v: unknown) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(v));
    const path = req.url!;
    if (req.method === "POST" && path === "/api/cli/start") {
      const code = "ABCD-EF23";
      const poll = randomBytes(16).toString("hex");
      codes.set(poll, { code, approved: false });
      return send(200, { code, poll, url: `${url}/cli?code=${code}`, interval: 2, expires_in: 600 });
    }
    if (req.method === "POST" && path === "/api/cli/token") {
      const c = codes.get(body.poll);
      if (!c) return send(200, { status: "expired" });
      if (!c.approved) return send(200, { status: "pending" });
      codes.delete(body.poll);
      const session = randomBytes(16).toString("hex");
      sessions.add(session);
      return send(200, { status: "ok", name: "ada", session, expires_in: 86_400 });
    }
    if (!sessions.has((req.headers.authorization ?? "").replace(/^Bearer /, ""))) return send(401, { error: "Sign in again." });
    if (req.method === "GET" && path === "/api/keys") return send(200, { keys });
    if (req.method === "POST" && path === "/api/keys") {
      if (!/^[a-z0-9-]+$/.test(body.name)) return send(400, { error: "A label is lowercase letters, digits and dashes." });
      const key = `kuriko_${randomBytes(32).toString("hex")}`;
      const view = { name: body.name, prefix: key.slice(0, 14), createdAt: new Date().toISOString(), revokedAt: null };
      keys.push(view);
      return send(200, { ...view, key });
    }
    if (req.method === "POST" && path === "/api/keys/revoke") {
      const k = keys.find((k) => k.prefix === body.key && !k.revokedAt);
      if (!k) return send(404, { error: "You have no active key like that." });
      k.revokedAt = new Date().toISOString();
      return send(200, { revoked: true });
    }
    send(404, { error: "not found" });
  });
  await new Promise<void>((resolve) => registry.listen(0, resolve));
  url = `http://localhost:${(registry.address() as { port: number }).port}`;
});
after(() => {
  registry.close();
  rmSync(config, { recursive: true, force: true });
});

/** A person in a browser: opens the page the CLI showed and approves the code on it. */
function browser(page: string, code: string) {
  signIns++;
  assert.equal(page, `${url}/cli?code=${code}`);
  for (const c of codes.values()) if (c.code === code) c.approved = true;
}
const waits: number[] = [];
const pause = async (ms: number) => void waits.push(ms);

test("signing in shows a code and the page to approve it on, and keeps the session for this user only", async () => {
  signOut();
  let shown: string[] = [];
  const s = await signIn(url, (page, code) => ((shown = [page, code]), browser(page, code)), pause);
  assert.equal(shown[1], "ABCD-EF23");
  assert.equal(s.name, "ada");
  assert.deepEqual(waits, [2000], "waits the interval the registry asks for");
  assert.equal(statSync(sessionFile()).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(sessionFile(), "utf8")).session, s.session);
});

test("a code that runs out ends with what to do", async () => {
  signOut();
  await assert.rejects(signIn(url, () => codes.clear(), pause), /ran out before it was approved/);
});

test("make, list and revoke keys with the saved session, without signing in again", async () => {
  await signIn(url, browser, pause);
  const before = signIns;
  const made = await createKey(url, "acme-prod", pause);
  assert.match(made.result.key, /^kuriko_[0-9a-f]{64}$/);
  assert.equal(made.name, "ada");
  assert.deepEqual((await listKeys(url, pause)).result.keys.map((k) => k.name), ["acme-prod"]);
  await revokeKey(url, made.result.prefix, pause);
  assert.ok((await listKeys(url, pause)).result.keys[0]!.revokedAt);
  assert.equal(signIns, before, "no new sign-in");
});

// asMe signs in with the real showCode (it would open a browser), so these tests check only that a
// fresh sign-in is asked for, by stopping it at the registry's /api/cli/start.
async function asksToSignIn(saved: object) {
  writeFileSync(sessionFile(), JSON.stringify(saved));
  const realFetch = globalThis.fetch;
  let started = false;
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/api/cli/start")) {
      started = true;
      throw new TypeError("stopped here");
    }
    return realFetch(input, init);
  };
  try {
    await listKeys(url, pause).catch(() => {});
  } finally {
    globalThis.fetch = realFetch;
  }
  return started;
}

test("a session the registry no longer takes, for another registry, or about to run out, means signing in again", async () => {
  const s = await signIn(url, browser, pause);
  assert.equal(await asksToSignIn(s), false, "a good session is used");
  assert.equal(await asksToSignIn({ ...s, session: "forged" }), true);
  assert.equal(await asksToSignIn({ ...s, url: "https://registry.example" }), true);
  assert.equal(await asksToSignIn({ ...s, expiresAt: Date.now() + 60_000 }), true);
});

test("errors say what to do: the registry's own words, or that it can't be reached", async () => {
  await signIn(url, browser, pause);
  await assert.rejects(createKey(url, "has space", pause), /A label is lowercase letters/);
  await assert.rejects(revokeKey(url, "kuriko_nope", pause), /no active key/);
  await assert.rejects(listKeys("http://localhost:1", pause), /Couldn't reach Kuriko's registry/);
});
