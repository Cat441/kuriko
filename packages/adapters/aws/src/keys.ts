import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Keys } from "@kuriko/adapter-core";
import { ACCOUNT, REGION, type AwsJsonCall } from "./api.ts";

/*
 * Envelope encryption with a KMS key. KMS's own Encrypt takes at most 4 KB, and a person's token set
 * can be bigger, so each encrypt asks KMS for a fresh 256-bit data key (GenerateDataKey), seals the
 * plaintext locally with AES-256-GCM, and keeps only the data key as KMS encrypted it. Decrypt has KMS
 * decrypt the data key. The data key is never stored unencrypted.
 *
 * The context binds twice: KMS checks it as the data key's encryption context (so KMS refuses to
 * decrypt with another, and CloudTrail records which context each decrypt was for), and GCM checks it as
 * additional authenticated data, with the header, so the header can't be changed either.
 *
 * KMS's encrypted data key names the key version itself, so blobs keep opening after KMS rotates the key.
 * Decrypt always names the configured key (KeyId): KMS refuses a blob from any other key, and nothing in
 * a blob (which comes from Kuriko's database) is used to pick a key or an address.
 *
 * What's stored:
 *   1 byte    format (1)
 *   2 bytes   length of KMS's encrypted data key (big-endian)
 *   n bytes   KMS's encrypted data key
 *   12 bytes  GCM IV
 *   16 bytes  GCM tag
 *   rest      ciphertext
 */

const FORMAT = 1;
const HEADER = 1 + 2;
const IV = 12;
const TAG = 16;
/** KMS's CiphertextBlob for a 32-byte data key is under 200 bytes; its documented maximum is 6144. */
const MAX_WRAPPED = 6144;
/** The encryption context's key: KMS takes a map, and Kuriko's context is one string. */
const CONTEXT_KEY = "kuriko";
/** A KMS key or alias ARN in one region and account. */
const KEY_ARN = /^arn:(aws|aws-cn|aws-us-gov):kms:([a-z0-9-]+):(\d{12}):(key\/[0-9a-f-]{36}|key\/mrk-[0-9a-f]{32}|alias\/[A-Za-z0-9/_-]{1,250})$/;

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

export class AwsKeys implements Keys {
  readonly #call: AwsJsonCall;
  readonly #key: string;
  readonly #region: string;

  /** `key`: the ARN of the install's KMS key (symmetric, ENCRYPT_DECRYPT), or of an alias for it. */
  constructor(call: AwsJsonCall, key: string, o: { region: string; account: string }) {
    const m = KEY_ARN.exec(key);
    if (!m) throw new Error(`Not a KMS key or alias ARN: "${key}"`);
    if (!REGION.test(o.region) || !ACCOUNT.test(o.account)) throw new Error("Not an AWS region and account");
    if (m[2] !== o.region || m[3] !== o.account) throw new Error(`The KMS key must be in the install's own account and region (${o.account}, ${o.region}): ${key}`);
    this.#call = call;
    this.#key = key;
    this.#region = o.region;
  }

  async encrypt(plaintext: Uint8Array, context: string) {
    const res = await this.#call<{ Plaintext?: string; CiphertextBlob?: string }>("kms", this.#region, "GenerateDataKey", {
      KeyId: this.#key,
      KeySpec: "AES_256",
      EncryptionContext: { [CONTEXT_KEY]: context },
    });
    const dataKey = Buffer.from(res.Plaintext ?? "", "base64");
    try {
      if (dataKey.length !== 32) throw new Error("KMS gave a data key of the wrong size");
      const wrapped = Buffer.from(res.CiphertextBlob ?? "", "base64");
      if (wrapped.length === 0 || wrapped.length > MAX_WRAPPED) throw new Error(`KMS's encrypted data key is ${wrapped.length} bytes`);
      const header = Buffer.alloc(HEADER);
      header.writeUInt8(FORMAT, 0);
      header.writeUInt16BE(wrapped.length, 1);
      const iv = randomBytes(IV);
      const c = createCipheriv("aes-256-gcm", dataKey, iv).setAAD(Buffer.concat([header, wrapped, Buffer.from(context)]));
      const body = Buffer.concat([c.update(plaintext), c.final()]);
      return new Uint8Array(Buffer.concat([header, wrapped, iv, c.getAuthTag(), body]));
    } finally {
      dataKey.fill(0);
    }
  }

  async decrypt(ciphertext: Uint8Array, context: string) {
    const buf = Buffer.from(ciphertext);
    const bad = () => new Error("Not a ciphertext from this install's KMS key");
    if (buf.length < HEADER + IV + TAG || buf.readUInt8(0) !== FORMAT) throw bad();
    const length = buf.readUInt16BE(1);
    if (length === 0 || length > MAX_WRAPPED || buf.length < HEADER + length + IV + TAG) throw bad();
    const header = buf.subarray(0, HEADER);
    const wrapped = buf.subarray(HEADER, HEADER + length);
    const iv = buf.subarray(HEADER + length, HEADER + length + IV);
    const tag = buf.subarray(HEADER + length + IV, HEADER + length + IV + TAG);
    const body = buf.subarray(HEADER + length + IV + TAG);

    const res = await this.#call<{ Plaintext?: string }>("kms", this.#region, "Decrypt", {
      KeyId: this.#key,
      CiphertextBlob: b64(wrapped),
      EncryptionContext: { [CONTEXT_KEY]: context },
    });
    const dataKey = Buffer.from(res.Plaintext ?? "", "base64");
    try {
      if (dataKey.length !== 32) throw new Error("KMS decrypted a key of the wrong size");
      const d = createDecipheriv("aes-256-gcm", dataKey, iv).setAAD(Buffer.concat([header, wrapped, Buffer.from(context)])).setAuthTag(tag);
      return new Uint8Array(Buffer.concat([d.update(body), d.final()]));
    } finally {
      dataKey.fill(0);
    }
  }
}
