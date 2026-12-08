import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Keys } from "@kuriko/adapter-core";
import { vaultOrigin, type VaultCall } from "./vault.ts";

/*
 * Envelope encryption. Key Vault can't bind a ciphertext to a context (its keys take no additional
 * authenticated data), and the contract requires that a ciphertext only opens with its own context.
 * So each encrypt makes a fresh 256-bit data key, seals the plaintext locally with AES-256-GCM (the
 * context as AAD, which GCM checks), and has Key Vault wrap the data key with the install's RSA key.
 * Decrypt has Key Vault unwrap it. The data key is never stored unwrapped.
 *
 * What's stored:
 *   1 byte    format (1)
 *   32 bytes  version of the Key Vault key that wrapped the data key (hex), so it still opens after rotation
 *   2 bytes   length of the wrapped data key (big-endian)
 *   n bytes   wrapped data key
 *   12 bytes  GCM IV
 *   16 bytes  GCM tag
 *   rest      ciphertext
 * The AAD is the first 35 bytes followed by the context, so the header can't be changed either.
 *
 * The blob comes from Kuriko's database, so nothing in it is ever used as an address: only the version,
 * checked to be 32 hex characters, goes into a URL built from the key configured here.
 */

const FORMAT = 1;
const VERSION = /^[0-9a-f]{32}$/;
const KEY_NAME = /^[0-9A-Za-z-]{1,127}$/;
const HEADER = 1 + 32 + 2;
const IV = 12;
const TAG = 16;
/** RSA-OAEP output is the key's size: 256 bytes for RSA-2048 up to 512 for RSA-4096. */
const MAX_WRAPPED = 1024;
const ALG = "RSA-OAEP-256";

const b64url = (b: Uint8Array) => Buffer.from(b).toString("base64url");
/** Key Vault answers in base64url (checked against a real vault), though its docs' examples use standard base64: Node reads both. */
const fromB64 = (s: string) => Buffer.from(s, "base64");

export class AzureKeys implements Keys {
  readonly #call: VaultCall;
  /** https://<vault>.vault.azure.net/keys/<name> */
  readonly #key: string;

  /** `vault`: Kuriko's own vault. `key`: the name of the RSA key in it that wraps data keys. */
  constructor(call: VaultCall, vault: string, key: string) {
    if (!KEY_NAME.test(key)) throw new Error(`Not a Key Vault key name: "${key}"`);
    this.#call = call;
    this.#key = `${vaultOrigin(vault)}/keys/${key}`;
  }

  async encrypt(plaintext: Uint8Array, context: string) {
    const dataKey = randomBytes(32);
    try {
      // No version: Key Vault wraps with the key's current one and says which in kid.
      const res = await this.#call<{ kid?: string; value?: string }>("POST", `${this.#key}/wrapkey`, { alg: ALG, value: b64url(dataKey) });
      const version = res.kid?.startsWith(`${this.#key}/`) ? res.kid.slice(this.#key.length + 1) : "";
      if (!VERSION.test(version)) throw new Error(`Key Vault wrapped with a key that isn't ${this.#key}: ${res.kid}`);
      const wrapped = fromB64(res.value ?? "");
      if (wrapped.length === 0 || wrapped.length > MAX_WRAPPED) throw new Error(`Key Vault's wrapped key is ${wrapped.length} bytes`);

      const header = Buffer.alloc(HEADER);
      header.writeUInt8(FORMAT, 0);
      header.write(version, 1, "ascii");
      header.writeUInt16BE(wrapped.length, 33);
      const iv = randomBytes(IV);
      const c = createCipheriv("aes-256-gcm", dataKey, iv).setAAD(Buffer.concat([header, Buffer.from(context)]));
      const body = Buffer.concat([c.update(plaintext), c.final()]);
      return new Uint8Array(Buffer.concat([header, wrapped, iv, c.getAuthTag(), body]));
    } finally {
      dataKey.fill(0);
    }
  }

  async decrypt(ciphertext: Uint8Array, context: string) {
    const buf = Buffer.from(ciphertext);
    if (buf.length < HEADER + IV + TAG || buf.readUInt8(0) !== FORMAT) throw new Error("Not a ciphertext from this install's Key Vault key");
    const version = buf.toString("ascii", 1, 33);
    const length = buf.readUInt16BE(33);
    if (!VERSION.test(version) || length === 0 || length > MAX_WRAPPED || buf.length < HEADER + length + IV + TAG)
      throw new Error("Not a ciphertext from this install's Key Vault key");
    const header = buf.subarray(0, HEADER);
    const wrapped = buf.subarray(HEADER, HEADER + length);
    const iv = buf.subarray(HEADER + length, HEADER + length + IV);
    const tag = buf.subarray(HEADER + length + IV, HEADER + length + IV + TAG);
    const body = buf.subarray(HEADER + length + IV + TAG);

    const res = await this.#call<{ value?: string }>("POST", `${this.#key}/${version}/unwrapkey`, { alg: ALG, value: b64url(wrapped) });
    const dataKey = fromB64(res.value ?? "");
    try {
      if (dataKey.length !== 32) throw new Error("Key Vault unwrapped a key of the wrong size");
      const d = createDecipheriv("aes-256-gcm", dataKey, iv).setAAD(Buffer.concat([header, Buffer.from(context)])).setAuthTag(tag);
      return new Uint8Array(Buffer.concat([d.update(body), d.final()]));
    } finally {
      dataKey.fill(0);
    }
  }
}
