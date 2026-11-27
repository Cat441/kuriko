import { test } from "node:test";
import assert from "node:assert/strict";
import { CommandError, expiredSignIn } from "./exec.ts";

test("a command error's reason is its Error line, without colour codes", () => {
  const raw = "\x1b[31m╷\x1b[0m\n\x1b[31m│\x1b[0m \x1b[1m\x1b[31mError: \x1b[0mFailed to load state: denied\n│\n╵\n";
  const e = new CommandError("terraform output", 1, raw);
  assert.equal(e.reason, "Failed to load state: denied");
  assert.doesNotMatch(e.message, /\x1b/);
  assert.equal(new CommandError("gcloud x", 2, "just one line\n").reason, "just one line");
  assert.equal(new CommandError("gcloud x", 2, "").reason, "exit 2");
});

test("recognises an expired Google sign-in", () => {
  assert.ok(expiredSignIn(`auth: "invalid_grant" "reauth related error (invalid_rapt)"`));
  assert.ok(expiredSignIn("ERROR: (gcloud.auth.application-default.print-access-token) Reauthentication failed."));
  assert.equal(expiredSignIn("Error 403: Permission denied"), false);
  // Each way Google says it, on its own.
  for (const said of ['"error": "invalid_rapt"', "reauth related error", '"error": "invalid_grant"', "Reauthentication required.", "Reauthentication is required.", "Reauthentication failed."])
    assert.equal(expiredSignIn(said), true, said);
});
