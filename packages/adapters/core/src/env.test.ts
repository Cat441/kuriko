import { test } from "node:test";
import assert from "node:assert/strict";
import { setting } from "./env.ts";

test("a missing setting is named; an empty one counts as set; a fallback fills in", () => {
  assert.throws(() => setting({}, "KURIKO_X"), /Missing required env var KURIKO_X/);
  assert.equal(setting({ KURIKO_X: "" }, "KURIKO_X"), "");
  assert.equal(setting({}, "KURIKO_X", "4000"), "4000");
  assert.equal(setting({ KURIKO_X: "a" }, "KURIKO_X", "4000"), "a");
});
