import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants, generateKeyPairSync, privateDecrypt, publicEncrypt, randomBytes, type KeyObject } from "node:crypto";
import { NotFoundError, checkKeys, checkSecrets } from "@kuriko/adapter-core";
import { createKeyVault, tokenSource, vaultOrigin } from "./index.ts";
import { createVaultCall } from "./vault.ts";

const OWN = "https://acme-kuriko.vault.azure.net";
const DATA = "https://acme-data.vault.azure.net";
const v = (c: string) => c.repeat(32);

/**
 * A Key Vault as Microsoft's REST docs describe it: secrets by name and version, and RSA-OAEP-256
 * wrap/unwrap with a key that has versions. A real vault answers wraps in base64url; this one answers
 * in standard base64, as the docs' own example does, so both are known to be read.
 */
function fakeVault() {
  const keyVersions = new Map<string, { publicKey: KeyObject; privateKey: KeyObject }>();
  let current = "";
  const rotate = () => {
    current = randomBytes(16).toString("hex");
    keyVersions.set(current, generateKeyPairSync("rsa", { modulusLength: 2048 })); // 3072 in real installs; 2048 keeps tests fast
    return current;
  };
  rotate();
  const secrets: Record<string, Record<string, string>> = {
    [`${OWN}/secrets/kuriko-auth-secret`]: { [v("a")]: "old", [v("b")]: "s3cr3t" },
    [`${DATA}/secrets/snowflake-key`]: { [v("c")]: "-----BEGIN PRIVATE KEY-----" },
  };
  const calls: string[] = [];
  let wrapKid: ((kid: string) => string) | null = null;
  const OAEP = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" };
  const error = (status: number, code: string) => Response.json({ error: { code, message: `${code} (fake)` } }, { status });

  const fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const u = new URL(input);
    calls.push(`${init.method ?? "GET"} ${u.origin}${u.pathname}`);
    assert.equal(u.searchParams.get("api-version"), "7.5");
    assert.equal((init.headers as Record<string, string>).authorization, "Bearer vault-token");
    assert.equal(init.redirect, "error");
    let m = /^\/secrets\/([^/]+)(?:\/([0-9a-f]{32}))?$/.exec(u.pathname);
    if (m && init.method === "GET") {
      const versions = secrets[`${u.origin}/secrets/${m[1]}`];
      const value = versions && (m[2] ? versions[m[2]] : Object.values(versions).at(-1));
      // As Key Vault answers an identity granted secrets one by one: no grant, no word on whether it exists.
      if (m[1] === "not-granted") return Response.json({ error: { code: "Forbidden", message: "Caller is not authorized to perform action on resource." } }, { status: 403 });
      if (m[1] === "behind-firewall") return Response.json({ error: { code: "Forbidden", message: "Client address is not authorized and caller is not a trusted service." } }, { status: 403 });
      return value === undefined ? error(404, "SecretNotFound") : Response.json({ value, id: `${u.origin}${u.pathname}` });
    }
    m = /^\/keys\/kuriko-user-tokens(?:\/([0-9a-f]{32}))?\/(wrapkey|unwrapkey)$/.exec(u.pathname);
    if (m && u.origin === OWN && init.method === "POST") {
      const body = JSON.parse(String(init.body)) as { alg: string; value: string };
      assert.equal(body.alg, "RSA-OAEP-256");
      assert.doesNotMatch(body.value, /[+/=]/, "Kuriko sends base64url");
      const version = m[1] ?? current;
      const pair = keyVersions.get(version);
      if (!pair) return error(404, "KeyNotFound");
      const kid = `${OWN}/keys/kuriko-user-tokens/${version}`;
      if (m[2] === "wrapkey") return Response.json({ kid: wrapKid ? wrapKid(kid) : kid, value: publicEncrypt({ key: pair.publicKey, ...OAEP }, Buffer.from(body.value, "base64url")).toString("base64") });
      try {
        return Response.json({ kid, value: privateDecrypt({ key: pair.privateKey, ...OAEP }, Buffer.from(body.value, "base64url")).toString("base64url") });
      } catch {
        return error(400, "BadParameter");
      }
    }
    return error(404, "NotFound");
  }) as typeof globalThis.fetch;

  let tokens = 0;
  const token = async (resource: string) => (assert.equal(resource, "https://vault.azure.net"), tokens++, "vault-token");
  const kv = createKeyVault({ vault: OWN, key: "kuriko-user-tokens", dataSourceVaults: [DATA], token, fetch });
  return { ...kv, calls, rotate, tokens: () => tokens, setWrapKid: (f: typeof wrapKid) => (wrapKid = f) };
}

describe("azure key vault (offline)", () => {
  test("secrets keep the contract's guarantee", async () => {
    const { secrets } = fakeVault();
    await checkSecrets(secrets, { ref: { id: `${OWN}/secrets/kuriko-auth-secret` }, value: "s3cr3t" });
  });

  test("a secret this install wasn't granted reads as not found, and says so; a vault firewall's refusal doesn't", async () => {
    const { secrets } = fakeVault();
    await assert.rejects(secrets.read({ id: `${OWN}/secrets/not-granted` }), (e: Error) => {
      assert.ok(e instanceof NotFoundError, e.name);
      assert.match(e.message, /doesn't exist, or this install isn't allowed to read it.*data_source_secrets/);
      return true;
    });
    await assert.rejects(secrets.read({ id: `${OWN}/secrets/behind-firewall` }), (e: Error) => e.name === "AzureApiError" && /403/.test(e.message));
  });

  test("keys keep the contract's guarantee", async () => {
    await checkKeys(fakeVault().keys);
  });

  test("a secret reads from Kuriko's vault or a data source's vault, by name or a version", async () => {
    const { secrets } = fakeVault();
    assert.deepEqual(secrets.ref("kuriko-auth-secret"), { id: `${OWN}/secrets/kuriko-auth-secret` });
    assert.equal(await secrets.read({ id: `${DATA}/secrets/snowflake-key` }), "-----BEGIN PRIVATE KEY-----");
    assert.equal(await secrets.read({ id: `${OWN}/secrets/kuriko-auth-secret/${v("a")}` }), "old", "the portal's secret identifier, with its version");
    assert.equal(await secrets.read({ id: `${OWN}/secrets/kuriko-auth-secret`, version: v("a") }), "old");
    assert.equal(await secrets.read({ id: `${OWN}/secrets/kuriko-auth-secret/` }), "s3cr3t");
  });

  test("a secret anywhere else, or any odd ref, is refused before a token is asked for", async () => {
    const kv = fakeVault();
    for (const id of [
      "https://other-team.vault.azure.net/secrets/x", // a vault nobody listed
      "https://acme-kuriko.vault.azure.net.example.com/secrets/x",
      "http://acme-kuriko.vault.azure.net/secrets/x",
      "https://acme-kuriko.vault.azure.net:8443/secrets/x",
      "https://user@acme-kuriko.vault.azure.net/secrets/x",
      `${OWN}/keys/kuriko-user-tokens`, // not a secret
      `${OWN}/secrets/x/../../keys/kuriko-user-tokens`,
      `${OWN}/secrets/x%2F..%2F..%2Fkeys`,
      `${OWN}/secrets/x?api-version=1`,
      `${OWN}/secrets/x/not-a-version`,
      `${OWN}/secrets/under_score`,
      `${OWN}/secrets/${"a".repeat(128)}`,
      "kuriko-auth-secret",
      "",
    ])
      await assert.rejects(kv.secrets.read({ id }), NotFoundError, id);
    await assert.rejects(kv.secrets.read({ id: `${OWN}/secrets/x`, version: "1/../2" }), NotFoundError);
    await assert.rejects(kv.secrets.read({ id: `${OWN}/secrets/x/${v("a")}`, version: v("b") }), /names version/);
    assert.equal(kv.tokens(), 0);
    assert.deepEqual(kv.calls, []);
  });

  test("a sealed token says nothing but which key version wrapped it, and still opens after the key rotates", async () => {
    const kv = fakeVault();
    const plain = new TextEncoder().encode("refresh-token-123");
    const before = await kv.keys.encrypt(plain, "user:a@co/hubspot");
    const firstVersion = Buffer.from(before).toString("ascii", 1, 33);
    kv.rotate();
    const after = await kv.keys.encrypt(plain, "user:a@co/hubspot");
    assert.notEqual(Buffer.from(after).toString("ascii", 1, 33), firstVersion, "new tokens use the new version");
    assert.deepEqual(await kv.keys.decrypt(before, "user:a@co/hubspot"), plain);
    assert.deepEqual(await kv.keys.decrypt(after, "user:a@co/hubspot"), plain);
    assert.ok(kv.calls.includes(`POST ${OWN}/keys/kuriko-user-tokens/${firstVersion}/unwrapkey`));
    assert.ok(kv.calls.every((c) => c.startsWith(`POST ${OWN}/keys/kuriko-user-tokens/`)), "keys only ever call Kuriko's own key");
  });

  test("changing any part of a sealed token stops it opening", async () => {
    const { keys } = fakeVault();
    const sealed = Buffer.from(await keys.encrypt(new TextEncoder().encode("refresh-token-123"), "user:a@co/hubspot"));
    const length = sealed.readUInt16BE(33);
    const parts = { format: 0, version: 5, length: 34, wrapped: 35 + 10, iv: 35 + length + 1, tag: 35 + length + 12 + 1, body: sealed.length - 1 };
    for (const [part, at] of Object.entries(parts)) {
      const bent = Buffer.from(sealed);
      bent[at] = part === "version" ? (bent[at] === 0x61 ? 0x62 : 0x61) : bent[at]! ^ 1; // keep the version hex, so it reaches Key Vault
      await assert.rejects(keys.decrypt(bent, "user:a@co/hubspot"), part);
    }
    await assert.rejects(keys.decrypt(sealed.subarray(0, 40), "user:a@co/hubspot"), /Not a ciphertext/);
    await assert.rejects(keys.decrypt(new Uint8Array(0), "user:a@co/hubspot"), /Not a ciphertext/);
  });

  test("the stored version is never an address: one that isn't 32 hex characters goes nowhere", async () => {
    const kv = fakeVault();
    const sealed = Buffer.from(await kv.keys.encrypt(new TextEncoder().encode("t"), "c"));
    const before = kv.calls.length;
    for (const fake of ["../../../../evil.example.com/x/y", "https://evil.example.com/abcdefg", v("A"), `${v("a").slice(0, 31)}/`]) {
      const bent = Buffer.from(sealed);
      bent.write(fake.padEnd(32, "a").slice(0, 32), 1, "ascii");
      await assert.rejects(kv.keys.decrypt(bent, "c"), /Not a ciphertext/, fake);
    }
    assert.equal(kv.calls.length, before, "nothing was sent anywhere");
  });

  test("encrypt refuses a wrap Key Vault says was done with some other key", async () => {
    const kv = fakeVault();
    for (const bend of [
      (kid: string) => kid.replace("kuriko-user-tokens", "someone-elses"),
      (kid: string) => kid.replace(OWN, DATA),
      (kid: string) => `${kid}/../x`,
      () => "",
    ]) {
      kv.setWrapKid(bend);
      await assert.rejects(kv.keys.encrypt(new TextEncoder().encode("t"), "c"), /isn't https:\/\/acme-kuriko/);
    }
  });

  test("the Key Vault client itself calls only the vaults it was given, before asking for a token", async () => {
    let tokens = 0;
    const call = createVaultCall(async () => (tokens++, "t"), [OWN], (async () => assert.fail("nothing is sent")) as unknown as typeof fetch);
    for (const url of [`${DATA}/secrets/x`, "https://evil.example.com/secrets/x", `https://u@${OWN.slice(8)}/secrets/x`, "http://acme-kuriko.vault.azure.net/secrets/x"])
      await assert.rejects(call("GET", url), /only calls the Key Vaults it was set up with/, url);
    assert.equal(tokens, 0);
  });

  test("vault URLs are Azure's public cloud and nothing looser", () => {
    assert.equal(vaultOrigin("https://acme-kuriko.vault.azure.net/"), OWN);
    for (const bad of ["https://acme--kuriko.vault.azure.net", "https://1acme.vault.azure.net", "https://ab.vault.azure.net", "https://acme.vault.azure.net/secrets", "https://acme.vault.azure.cn", "http://acme.vault.azure.net", "acme"])
      assert.throws(() => vaultOrigin(bad), bad);
  });
});

describe("azure tokens (offline)", () => {
  test("in Container Apps: the managed identity endpoint, with the user-assigned identity's client id", async () => {
    const seen: { url: URL; header?: string }[] = [];
    let now = 1_000_000_000_000;
    const source = tokenSource(
      { IDENTITY_ENDPOINT: "http://localhost:42356/msi/token", IDENTITY_HEADER: "853b9a84", AZURE_CLIENT_ID: "client-1" },
      {
        now: () => now,
        az: async () => assert.fail("not az inside Azure"),
        fetch: (async (url: URL, init: RequestInit) => {
          seen.push({ url, header: (init.headers as Record<string, string>)["X-IDENTITY-HEADER"] });
          return Response.json({ access_token: `t${seen.length}`, expires_on: String(now / 1000 + 3600), token_type: "Bearer" });
        }) as unknown as typeof fetch,
      },
    );
    const [a, b] = await Promise.all([source("https://vault.azure.net"), source("https://vault.azure.net")]);
    assert.deepEqual([a, b], ["t1", "t1"], "callers at once share one request");
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.url.origin + seen[0]!.url.pathname, "http://localhost:42356/msi/token");
    assert.deepEqual(Object.fromEntries(seen[0]!.url.searchParams), { resource: "https://vault.azure.net", "api-version": "2019-08-01", client_id: "client-1" });
    assert.equal(seen[0]!.header, "853b9a84");
    now += 50 * 60_000;
    assert.equal(await source("https://vault.azure.net"), "t1", "still good");
    now += 6 * 60_000;
    assert.equal(await source("https://vault.azure.net"), "t2", "renewed before it runs out");
  });

  test("a failed request isn't cached, and says what went wrong", async () => {
    let fail = true;
    const source = tokenSource(
      { IDENTITY_ENDPOINT: "http://localhost:42356/msi/token", IDENTITY_HEADER: "h" },
      { fetch: (async () => (fail ? Response.json({ message: "identity not assigned" }, { status: 400 }) : Response.json({ access_token: "ok", expires_on: "9999999999" }))) as unknown as typeof fetch },
    );
    await assert.rejects(source("https://vault.azure.net"), /no token for https:\/\/vault\.azure\.net: 400 identity not assigned/);
    fail = false;
    assert.equal(await source("https://vault.azure.net"), "ok");
  });

  test("elsewhere (a laptop, the contract tests): the signed-in az account", async () => {
    const asked: string[] = [];
    const source = tokenSource({}, { az: async (resource) => (asked.push(resource), JSON.stringify({ accessToken: "from-az", expires_on: 9999999999 })), fetch: (async () => assert.fail("no endpoint")) as unknown as typeof fetch });
    assert.equal(await source("https://vault.azure.net"), "from-az");
    assert.deepEqual(asked, ["https://vault.azure.net"]);
  });
});

// Real Key Vault: set KURIKO_AZURE_TEST_VAULT to its URL (see README for the fixtures). Skipped otherwise.
// Tokens come from the signed-in az account.
const realVault = process.env.KURIKO_AZURE_TEST_VAULT;
if (realVault) {
  describe("azure key vault (real)", () => {
    const kv = createKeyVault({ vault: realVault, key: "kuriko-user-tokens" });

    test("secrets keep the contract's guarantee", async () => {
      await checkSecrets(kv.secrets, { ref: kv.secrets.ref("kuriko-contract-secret"), value: "contract-secret-value" });
    });

    test("keys keep the contract's guarantee", async () => {
      await checkKeys(kv.keys);
    });

    test("a token sealed before the key rotates still opens after", async () => {
      const plain = new TextEncoder().encode("refresh-token-123");
      const before = await kv.keys.encrypt(plain, "user:a@co/hubspot");
      execFileSync("az", ["keyvault", "key", "rotate", "--id", `${vaultOrigin(realVault)}/keys/kuriko-user-tokens`, "--output", "none"]);
      const after = await kv.keys.encrypt(plain, "user:a@co/hubspot");
      assert.notEqual(Buffer.from(after).toString("ascii", 1, 33), Buffer.from(before).toString("ascii", 1, 33), "new tokens use the new version");
      assert.deepEqual(await kv.keys.decrypt(before, "user:a@co/hubspot"), plain);
      assert.deepEqual(await kv.keys.decrypt(after, "user:a@co/hubspot"), plain);
    });
  });
}
