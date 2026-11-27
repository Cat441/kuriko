import type { Keys } from "@kuriko/adapter-core";
import type { Call } from "./api.ts";

const b64 = (b: Uint8Array | string) => Buffer.from(b).toString("base64");

/**
 * Cloud KMS. The context is passed as additional authenticated data, so a ciphertext only decrypts
 * with the context it was sealed for. Plaintexts are small (OAuth tokens), well under KMS's 64 KiB.
 */
export class GcpKeys implements Keys {
  readonly #call: Call;
  readonly #key: string;
  constructor(call: Call, key: string) {
    this.#call = call;
    this.#key = key;
  }

  async encrypt(plaintext: Uint8Array, context: string) {
    const res = await this.#call<{ ciphertext: string }>("POST", `https://cloudkms.googleapis.com/v1/${this.#key}:encrypt`, {
      plaintext: b64(plaintext),
      additionalAuthenticatedData: b64(context),
    });
    return new Uint8Array(Buffer.from(res.ciphertext, "base64"));
  }

  async decrypt(ciphertext: Uint8Array, context: string) {
    const res = await this.#call<{ plaintext?: string }>("POST", `https://cloudkms.googleapis.com/v1/${this.#key}:decrypt`, {
      ciphertext: b64(ciphertext),
      additionalAuthenticatedData: b64(context),
    });
    return new Uint8Array(Buffer.from(res.plaintext ?? "", "base64"));
  }
}
