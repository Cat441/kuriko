// Signing keys after the auth secret changes. Better Auth keeps its token-signing keys in the `jwks`
// table, each private key encrypted with the auth secret. Once the secret is new, keys made with the
// old one are dead weight at best; at worst, whoever has the old secret (it used to sit in Terraform
// state) and the database could still sign tokens with them, which the gateway would accept as long
// as the key is published. So they're deleted, not just expired (expired keys stay published).
import { symmetricDecrypt, type SecretConfig } from "better-auth/crypto";

export interface StoredKey {
  id: string;
  privateKey: string;
}

/** The keys the current secret can't decrypt: made with an earlier secret. */
export async function keysFromOtherSecrets(keys: readonly StoredKey[], secret: string | SecretConfig): Promise<string[]> {
  const stale: string[] = [];
  for (const k of keys) {
    try {
      await symmetricDecrypt({ key: secret, data: JSON.parse(k.privateKey) });
    } catch {
      stale.push(k.id);
    }
  }
  return stale;
}
