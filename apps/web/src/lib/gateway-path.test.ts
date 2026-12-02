import { test } from "node:test";
import assert from "node:assert/strict";
import { isGatewayPath } from "./gateway-path.ts";

test("every path kuriko-web calls is allowed", () => {
  for (const rest of ["publish", "rollback", "visibility", "sharing", "archive", "restore", "origin", "export", "deploys/d-0123456789", "deploys/d-0123456789/log", "reviews/r-0123456789"])
    assert.ok(isGatewayPath(`/tools/my-tool-2/${rest}`), rest);
});

test("an id that isn't a tool's can't make another path", () => {
  for (const id of ["..", ".", "a/../b", "../../hooks", "a%2e%2e", "a?x=1", "a#b", "A", "", "a b", "a\n", "1a", "a".repeat(41)])
    assert.equal(isGatewayPath(`/tools/${id}/publish`), false, JSON.stringify(id));
  assert.equal(isGatewayPath("/tools/a"), false);
  assert.equal(isGatewayPath("/tools/a/deploys/../publish"), false);
});
