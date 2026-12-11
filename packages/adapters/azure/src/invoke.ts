import { createHash } from "node:crypto";
import type { JsonWebKey } from "node:crypto";
import { vaultOrigin, type VaultCall } from "./vault.ts";

/** How long an invoke token is valid, and when a cached one is replaced. The doorman accepts at most 15 minutes. */
const TOKEN_LIFETIME_S = 10 * 60;
const RENEW_S = 2 * 60;
const VERSION = /^[0-9a-f]{32}$/;
const KEY_NAME = /^[0-9A-Za-z-]{1,127}$/;
const TOOL_ID = /^[a-z](?:[a-z0-9-]*[a-z0-9])?$/;

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

/**
 * Invoke tokens for tools' doormen (see packages/doorman), signed by an EC P-256 key in Kuriko's own
 * Key Vault: the private key never leaves the vault. Each doorman is given the key's public versions
 * when its tool is deployed. A token names one tool and lasts ten minutes; one is kept per tool and
 * renewed before it runs out, so the vault is asked rarely.
 */
export class InvokeSigner {
  readonly #call: VaultCall;
  /** https://<vault>.vault.azure.net/keys/<name> */
  readonly #key: string;
  readonly #now: () => number;
  readonly #tokens = new Map<string, Promise<{ token: string; exp: number }>>();

  constructor(call: VaultCall, vault: string, key: string, now: () => number = Date.now) {
    if (!KEY_NAME.test(key)) throw new Error(`Not a Key Vault key name: "${key}"`);
    this.#call = call;
    this.#key = `${vaultOrigin(vault)}/keys/${key}`;
    this.#now = now;
  }

  /** A token for `toolId`'s doorman, valid for at least two more minutes. */
  async token(toolId: string): Promise<string> {
    if (!TOOL_ID.test(toolId)) throw new Error(`Not a tool id: ${toolId}`);
    const nowS = Math.floor(this.#now() / 1000);
    const cached = await this.#tokens.get(toolId)?.catch(() => null);
    if (cached && cached.exp - RENEW_S > nowS) return cached.token;
    const p = this.#sign(toolId, nowS);
    this.#tokens.set(toolId, p);
    p.catch(() => this.#tokens.get(toolId) === p && this.#tokens.delete(toolId));
    return (await p).token;
  }

  async #sign(toolId: string, iat: number) {
    const version = await this.#current();
    const exp = iat + TOKEN_LIFETIME_S;
    const input = `${b64({ alg: "ES256", typ: "JWT", kid: version })}.${b64({ iss: "kuriko", aud: `tool:${toolId}`, iat, exp })}`;
    const digest = createHash("sha256").update(input).digest("base64url");
    // ES256 signatures come back as r||s, 64 bytes: what a JWT carries.
    const res = await this.#call<{ kid?: string; value?: string }>("POST", `${this.#key}/${version}/sign`, { alg: "ES256", value: digest });
    const sig = Buffer.from(res.value ?? "", "base64");
    if (sig.length !== 64) throw new Error(`Key Vault's ES256 signature is ${sig.length} bytes`);
    return { token: `${input}.${sig.toString("base64url")}`, exp };
  }

  /** The key's current version: tokens name it, so a doorman knows which public key to check with. */
  async #current(): Promise<string> {
    const res = await this.#call<{ key?: { kid?: string } }>("GET", this.#key);
    const version = res.key?.kid?.startsWith(`${this.#key}/`) ? res.key.kid.slice(this.#key.length + 1) : "";
    if (!VERSION.test(version)) throw new Error(`Key Vault's invoke key has no usable version: ${res.key?.kid}`);
    return version;
  }

  /**
   * The public halves of every enabled version, by version, for a doorman. A doorman deployed now
   * accepts tokens from any of them; one deployed before a rotation doesn't know the new version, so
   * rotating this key means redeploying tools (a known gap).
   */
  async publicKeys(): Promise<Record<string, JsonWebKey>> {
    const out: Record<string, JsonWebKey> = {};
    let next: string | undefined = `${this.#key}/versions?maxresults=25`;
    const versions: string[] = [];
    while (next) {
      const page: { value?: { kid?: string; attributes?: { enabled?: boolean } }[]; nextLink?: string } = await this.#call("GET", next);
      for (const v of page.value ?? []) {
        const version = v.kid?.startsWith(`${this.#key}/`) ? v.kid.slice(this.#key.length + 1) : "";
        if (VERSION.test(version) && v.attributes?.enabled !== false) versions.push(version);
      }
      // Key Vault's next page is on the same vault: the call refuses any other.
      next = page.nextLink;
    }
    for (const version of versions) {
      const k = (await this.#call<{ key?: { kty?: string; crv?: string; x?: string; y?: string } }>("GET", `${this.#key}/${version}`)).key;
      if (k?.kty !== "EC" && k?.kty !== "EC-HSM") throw new Error(`The invoke key must be an EC key, not ${k?.kty}`);
      if (k.crv !== "P-256" || !k.x || !k.y) throw new Error(`The invoke key must be P-256, not ${k.crv}`);
      out[version] = { kty: "EC", crv: "P-256", x: b64url(k.x), y: b64url(k.y) };
    }
    if (!Object.keys(out).length) throw new Error("Key Vault's invoke key has no enabled version");
    return out;
  }
}

/** Key Vault may answer in either base64 flavour; a JWK wants base64url. */
const b64url = (s: string) => Buffer.from(s, "base64").toString("base64url");
