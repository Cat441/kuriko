import { NotFoundError, type SecretRef, type Secrets } from "@kuriko/adapter-core";
import { AzureApiError } from "./http.ts";
import { vaultOrigin, type VaultCall } from "./vault.ts";

/** Key Vault's rules for a secret's name (1–127 letters, digits and hyphens) and a version (32 hex). */
const NAME = /^[0-9A-Za-z-]{1,127}$/;
const VERSION = /^[0-9a-f]{32}$/;

/**
 * Key Vault secrets, read-only. A ref is the secret's URL, as the portal shows it:
 * https://<vault>.vault.azure.net/secrets/<name>, optionally with /<version> (or the version in
 * ref.version). Kuriko's own secrets are in its own vault; a data source's can be in any vault the
 * install was set up with (Terraform's data_source_secrets), so a team needn't copy one it already keeps.
 */
export class AzureSecrets implements Secrets {
  readonly #call: VaultCall;
  readonly #own: string;
  readonly #vaults: ReadonlySet<string>;

  /** `vaults`: every vault a ref may name, Kuriko's own (`ownVault`) included. */
  constructor(call: VaultCall, ownVault: string, vaults: readonly string[]) {
    this.#call = call;
    this.#own = vaultOrigin(ownVault);
    this.#vaults = new Set([this.#own, ...vaults.map(vaultOrigin)]);
  }

  ref(name: string): SecretRef {
    return { id: `${this.#own}/secrets/${name}` };
  }

  async read(ref: SecretRef) {
    const { origin, name, version } = this.#parse(ref);
    try {
      const res = await this.#call<{ value?: string }>("GET", `${origin}/secrets/${name}${version ? `/${version}` : ""}`);
      return res.value ?? "";
    } catch (e) {
      // The gateway is granted secrets one by one, never a whole vault, so Key Vault won't say whether
      // a secret it can't read exists: a missing secret and an ungranted one both answer 403. Either
      // way it's not one this install can read. (A vault firewall's 403 is a different problem.)
      if (e instanceof AzureApiError && e.status === 403 && !/firewall|client address/i.test(e.message))
        throw new NotFoundError(`${origin}/secrets/${name} doesn't exist, or this install isn't allowed to read it (each secret is granted on its own: Terraform's data_source_secrets)`);
      throw e;
    }
  }

  /** Strict, so a stored ref can't be bent into another vault or another API path. */
  #parse(ref: SecretRef) {
    let u: URL;
    try {
      u = new URL(ref.id);
    } catch {
      throw new NotFoundError(`Not a Key Vault secret URL: ${ref.id}`);
    }
    if (!this.#vaults.has(u.origin) || u.username || u.password || u.search || u.hash)
      throw new NotFoundError(`${ref.id} isn't in a Key Vault this install was set up to read`);
    const m = /^\/secrets\/([^/]+)(?:\/([^/]+))?\/?$/.exec(u.pathname);
    const [name, inUrl] = [m?.[1], m?.[2]];
    if (!name || !NAME.test(name)) throw new NotFoundError(`Not a Key Vault secret URL: ${ref.id}`);
    if (inUrl && ref.version && inUrl !== ref.version) throw new NotFoundError(`${ref.id} names version ${inUrl}, but the ref says ${ref.version}`);
    const version = ref.version ?? inUrl;
    if (version !== undefined && !VERSION.test(version)) throw new NotFoundError(`Not a Key Vault secret version: ${version}`);
    return { origin: u.origin, name, version };
  }
}
