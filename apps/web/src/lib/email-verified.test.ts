import { test } from "node:test";
import assert from "node:assert/strict";
import { saysUnverified } from "./email-verified.ts";

test("only an explicit no from the provider counts as unverified", () => {
  for (const no of [false, "false", "False", " false "]) assert.equal(saysUnverified(no), true, JSON.stringify(no));
  for (const fine of [true, "true", undefined, null, "", 0]) assert.equal(saysUnverified(fine), false, JSON.stringify(fine));
});
