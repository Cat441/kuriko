import { test } from "node:test";
import assert from "node:assert/strict";
import { canCloseIssue, canTriage, checkComment, checkIssue, cleanLabels, kindLabel } from "./issues.ts";
import type { Principal } from "./types.ts";

const person = (email: string, role: Principal["role"] = "Viewer") => ({ email, name: email, role, groups: [] }) as unknown as Principal;
const tool = { ownerEmail: "owner@co.com" };

test("the owner and admins triage; others don't", () => {
  assert.equal(canTriage(person("owner@co.com", "Builder"), tool), true);
  assert.equal(canTriage(person("boss@co.com", "Admin"), tool), true);
  assert.equal(canTriage(person("someone@co.com", "Builder"), tool), false);
});

test("authors close their own issues; triagers close anyone's", () => {
  const issue = { author: "ana@co.com" };
  assert.equal(canCloseIssue(person("ana@co.com"), tool, issue), true);
  assert.equal(canCloseIssue(person("owner@co.com"), tool, issue), true);
  assert.equal(canCloseIssue(person("bo@co.com"), tool, issue), false);
});

test("a new issue needs a title, within limits", () => {
  assert.deepEqual(checkIssue({ title: "  Export   to CSV ", body: " please \n" }), { title: "Export to CSV", body: "please" });
  assert.ok("error" in checkIssue({ title: "   " }));
  assert.ok("error" in checkIssue({ title: 42 }));
  assert.ok("error" in checkIssue({ title: "x".repeat(201) }));
  assert.ok("error" in checkIssue({ title: "ok", body: "x".repeat(20_001) }));
  assert.deepEqual(checkIssue({ title: "ok" }), { title: "ok", body: "" });
});

test("comments can't be empty", () => {
  assert.deepEqual(checkComment(" +1 "), { body: "+1" });
  assert.ok("error" in checkComment("  "));
  assert.ok("error" in checkComment(null));
});

test("labels: known ones only, deduplicated, in a fixed order", () => {
  assert.deepEqual(cleanLabels(["ui", "bug", "ui"]), ["bug", "ui"]);
  assert.deepEqual(cleanLabels([]), []);
  assert.equal(cleanLabels(["wontfix"]), null);
  assert.equal(cleanLabels("bug"), null);
  assert.equal(kindLabel("bug"), "bug");
  assert.equal(kindLabel("feature"), "enhancement");
});
