import { test } from "node:test";
import assert from "node:assert/strict";
import { symmetricEncrypt } from "better-auth/crypto";
import { keysFromOtherSecrets } from "./auth-keys.ts";

test("after the auth secret changes, keys made with the old one are found, and only those", async () => {
  const OLD = "old-secret-0123456789abcdef0123456789abcdef";
  const NEW = "new-secret-0123456789abcdef0123456789abcdef";
  const stored = async (id: string, secret: string) => ({ id, privateKey: JSON.stringify(await symmetricEncrypt({ key: secret, data: '{"kty":"RSA"}' })) });
  const keys = [await stored("k-old", OLD), await stored("k-new", NEW), { id: "k-junk", privateKey: '"not a ciphertext"' }];
  assert.deepEqual(await keysFromOtherSecrets(keys, NEW), ["k-old", "k-junk"]);
  assert.deepEqual(await keysFromOtherSecrets(keys, OLD), ["k-new", "k-junk"]);
  assert.deepEqual(await keysFromOtherSecrets([], NEW), []);
});
