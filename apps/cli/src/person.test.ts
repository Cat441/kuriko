import { test } from "node:test";
import assert from "node:assert/strict";
import { describeRemoval } from "./person.ts";

test("removing someone says what happens to each thing they hold", () => {
  const lines = describeRemoval("lee@acme.com", "ana@acme.com", { known: true, sessions: 2, tools: ["crm", "pipeline"], connections: ["notion"], pendingRequests: 1 });
  assert.match(lines[0]!, /Signs lee@acme.com out of Kuriko everywhere \(2 browser sessions now/);
  assert.match(lines[1]!, /Hands 2 tools to ana@acme.com: crm, pipeline/);
  assert.match(lines[2]!, /connections to notion/);
  assert.match(lines[3]!, /1 pending access request$/);
  assert.match(lines.at(-1)!, /Frees lee@acme.com for whoever gets it next/);
  assert.match(describeRemoval("x@acme.com", "ana@acme.com", { known: false, sessions: 0, tools: [], connections: [], pendingRequests: 0 })[0]!, /never signed in/);
});
