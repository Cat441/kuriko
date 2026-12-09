import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { checkout, fromEnv } from "./from-env.ts";

// The local cloud's data folder is named after the checkout: a different folder here would start
// `npm run try` with an empty cloud, and everyone's local tools would seem to be gone.
test("the checkout is the repository root, as the gateway worked it out before", () => {
  assert.ok(existsSync(join(checkout, "apps/gateway/src/main.ts")), checkout);
  assert.ok(existsSync(join(checkout, "docker-compose.yml")), checkout);
});

test("fromEnv names the secrets file when it isn't set", async () => {
  await assert.rejects(fromEnv({}), /Missing required env var KURIKO_LOCAL_SECRETS_FILE/);
});
