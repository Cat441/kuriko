import { createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import { inEmailDomains, type Claims } from "@kuriko/access";

export interface OidcConfig {
  /** Exact issuer URL; tokens from any other issuer are rejected. */
  issuer: string;
  /** This gateway's audience; tokens minted for other apps are rejected. */
  audience: string;
  /** Claim carrying IdP group identifiers. */
  groupsClaim: string;
  /** Required JWT `typ` header, e.g. "at+jwt" (RFC 9068) so ID tokens and other JWTs from the same issuer are refused. */
  requireTyp?: string;
  /**
   * Where to fetch the issuer's signing keys, if not from its discovery document. For when the
   * gateway reaches the issuer at a different (internal) address than the public one in `iss`.
   * Tokens must still carry exactly `issuer`.
   */
  jwksUrl?: string;
  /**
   * The install's own email domains. Tokens for anyone else (an IdP's guests and partners) are
   * refused. Unset only for tests and the local stack.
   */
  emailDomains?: readonly string[];
}

export class AuthError extends Error {
  override name = "AuthError";
}

const SKEW_S = 60;
const MIN_REFRESH_MS = 30_000;
/** How soon after a failed fetch of the keys another may be tried. */
const RETRY_MS = 1_000;
const b64url = (s: string) => Buffer.from(s, "base64url");

type Payload = Record<string, unknown> & { iss?: unknown; aud?: unknown; exp?: unknown; nbf?: unknown };

/**
 * Verifies OIDC access tokens (RS256 JWTs) against the issuer's published keys. Identity only
 * ever comes from here: nothing downstream accepts a user, group or role from request input.
 */
export function createVerifier(cfg: OidcConfig) {
  let jwksUri: string | undefined = cfg.jwksUrl;
  let keys = new Map<string, KeyObject>();
  let nextFetch = 0;
  let fetching: Promise<void> | null = null;

  /** One fetch at a time: requests that arrive meanwhile wait for it, rather than being refused for want of keys. */
  function refreshKeys(): Promise<void> {
    if (fetching) return fetching;
    // Rate-limited so tokens with made-up key IDs can't make us hammer the IdP.
    if (Date.now() < nextFetch) return Promise.resolve();
    fetching = fetchKeys()
      .then(
        () => void (nextFetch = Date.now() + MIN_REFRESH_MS),
        (e) => {
          // Sooner after a failure, so a blip at the IdP doesn't refuse everyone for long; still limited.
          nextFetch = Date.now() + RETRY_MS;
          throw e;
        },
      )
      .finally(() => void (fetching = null));
    return fetching;
  }

  async function fetchKeys() {
    if (!jwksUri) {
      const doc = (await (await fetch(`${cfg.issuer}/.well-known/openid-configuration`)).json()) as { issuer: string; jwks_uri: string };
      if (doc.issuer !== cfg.issuer) throw new Error(`IdP reports issuer ${doc.issuer}, expected ${cfg.issuer}`);
      jwksUri = doc.jwks_uri;
    }
    const res = await fetch(jwksUri);
    if (!res.ok) throw new Error(`IdP's signing keys answered ${res.status}`);
    const { keys: jwks } = (await res.json()) as { keys: (JsonWebKey & { kid?: string; use?: string; kty?: string })[] };
    keys = new Map(
      jwks.filter((k) => k.kid && k.kty === "RSA" && (k.use ?? "sig") === "sig").map((k) => [k.kid!, createPublicKey({ key: k, format: "jwk" })]),
    );
  }

  async function keyFor(kid: string) {
    if (!keys.has(kid)) await refreshKeys();
    return keys.get(kid);
  }

  return async function verifyAccessToken(token: string): Promise<Claims> {
    const parts = token.split(".");
    if (parts.length !== 3) throw new AuthError("malformed token");
    const [h, p, s] = parts as [string, string, string];

    let header: { alg?: string; kid?: string; typ?: string };
    let payload: Payload;
    try {
      header = JSON.parse(b64url(h).toString());
      payload = JSON.parse(b64url(p).toString());
    } catch {
      throw new AuthError("malformed token");
    }
    // Pin the algorithm: never let the token choose how it is verified.
    if (header.alg !== "RS256" || !header.kid) throw new AuthError("unsupported token");
    if (cfg.requireTyp && header.typ?.toLowerCase() !== cfg.requireTyp.toLowerCase()) throw new AuthError("not an access token");
    const key = await keyFor(header.kid);
    if (!key || !verify("RSA-SHA256", Buffer.from(`${h}.${p}`), key, b64url(s))) throw new AuthError("bad signature");

    const now = Date.now() / 1000;
    if (payload.iss !== cfg.issuer) throw new AuthError("wrong issuer");
    if (![payload.aud].flat().includes(cfg.audience)) throw new AuthError("wrong audience");
    if (typeof payload.exp !== "number" || payload.exp + SKEW_S < now) throw new AuthError("expired");
    if (typeof payload.nbf === "number" && payload.nbf - SKEW_S > now) throw new AuthError("not yet valid");

    const subject = payload.sub;
    if (typeof subject !== "string" || !subject) throw new AuthError("token has no subject");
    const email = payload.email;
    if (typeof email !== "string" || !email) throw new AuthError("token has no email");
    if (payload.email_verified === false) throw new AuthError("email not verified");
    if (cfg.emailDomains && !inEmailDomains(email, cfg.emailDomains)) throw new AuthError("not one of this company's accounts");
    const rawGroups = payload[cfg.groupsClaim] ?? [];
    if (!Array.isArray(rawGroups) || !rawGroups.every((g) => typeof g === "string")) throw new AuthError("malformed groups claim");
    const name = typeof payload.name === "string" ? payload.name : email;
    // Passes for opening a tool name the one tool they're for (kuriko-web's signPass).
    const tool = typeof payload.kuriko_tool === "string" ? payload.kuriko_tool : undefined;

    return { email, name, idpGroups: rawGroups, subject, ...(tool ? { tool } : {}) };
  };
}

export type VerifyAccessToken = ReturnType<typeof createVerifier>;
