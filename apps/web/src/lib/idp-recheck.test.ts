import { test } from "node:test";
import assert from "node:assert/strict";
import { IDP_RECHECK_S, signedInRecently } from "./idp-recheck.ts";

test("AI apps keep refreshing only while the person signed in at the provider within the last day", () => {
  const now = Date.parse("2026-11-17T12:00:00Z");
  assert.equal(IDP_RECHECK_S, 86_400);
  assert.ok(signedInRecently(new Date(now - 60_000), now));
  assert.ok(signedInRecently(new Date(now - IDP_RECHECK_S * 1000), now));
  assert.equal(signedInRecently(new Date(now - IDP_RECHECK_S * 1000 - 1), now), false);
  assert.equal(signedInRecently(null, now), false, "no session at all: never signed in, or removed");
});
