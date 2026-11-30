import { test } from "node:test";
import assert from "node:assert/strict";
import { KNOWN_CLIENTS, allowedClient, isClientDocumentUrl } from "./clients.ts";
import { describeChange, diffPolicy, parsePolicy } from "./policy-file.ts";

const ref = (name: string) => `projects/p/secrets/${name}`;

test("a client is allowed by its known name, or by its exact metadata document URL", () => {
  assert.equal(allowedClient("https://claude.ai/oauth/claude-code-client-metadata", ["claude-code"]), "claude-code");
  assert.equal(allowedClient("https://claude.ai/oauth/claude-code-client-metadata", ["claude"]), null);
  assert.equal(allowedClient("https://tools.acme.com/oauth/client.json", ["https://tools.acme.com/oauth/client.json"]), "https://tools.acme.com/oauth/client.json");
  assert.equal(allowedClient("https://tools.acme.com/oauth/client.json?x=1", ["https://tools.acme.com/oauth/client.json"]), null);
  assert.equal(allowedClient("https://claude.ai/oauth/claude-code-client-metadata", []), null);
});

test("Codex's per-server documents match one path segment, and nothing else under chatgpt.com", () => {
  for (const ok of ["https://chatgpt.com/oauth/codex/client.json", "https://chatgpt.com/oauth/codex/XuuuHAzzHOni/client.json"])
    assert.equal(allowedClient(ok, ["codex"]), "codex", ok);
  for (const no of [
    "https://chatgpt.com/oauth/codex/a/b/client.json",
    "https://chatgpt.com/oauth/codex//client.json",
    "https://chatgpt.com/oauth/codex/x/client.jsonp",
    "https://chatgpt.com.evil.example/oauth/codex/x/client.json",
    "https://chatgpt.com/oauth/other/client.json",
  ])
    assert.equal(allowedClient(no, ["codex"]), null, no);
});

test("Lovable signs in with its own metadata document", () => {
  assert.equal(allowedClient("https://api.lovable.dev/.well-known/oauth-client", ["lovable"]), "lovable");
  assert.deepEqual(parsePolicy({ clients: ["lovable"] }, ref).clients, ["lovable"]);
});

test("every known client's document is a valid CIMD URL (patterns aside)", () => {
  for (const c of KNOWN_CLIENTS) for (const d of c.documents) assert.ok(isClientDocumentUrl(d.replaceAll("*", "x")), `${c.id}: ${d}`);
  assert.ok(!isClientDocumentUrl("http://example.com/client.json"));
  assert.ok(!isClientDocumentUrl("https://example.com/"));
  assert.ok(!isClientDocumentUrl("https://example.com/client.json#x"));
});

test("policy.yaml clients: no section means the clients installs always had; an empty list means none", () => {
  assert.deepEqual(parsePolicy({}, ref).clients, ["claude", "claude-code"]);
  assert.deepEqual(parsePolicy({ clients: [] }, ref).clients, []);
  assert.deepEqual(parsePolicy({ clients: ["codex", "claude-code", "https://tools.acme.com/oauth/client.json"] }, ref).clients, [
    "claude-code",
    "codex",
    "https://tools.acme.com/oauth/client.json",
  ]);
});

test("policy.yaml clients: unknown names, non-https URLs and repeats are explained", () => {
  assert.throws(() => parsePolicy({ clients: ["windsurf"] }, ref), /doesn't know a client called "windsurf". Use one of claude-code, claude, codex, chatgpt, vscode, cursor/);
  assert.throws(() => parsePolicy({ clients: ["http://tools.acme.com/client.json"] }, ref), /isn't a client metadata document URL/);
  assert.throws(() => parsePolicy({ clients: ["codex", "codex"] }, ref), /codex is listed twice/);
  assert.throws(() => parsePolicy({ clients: "codex" }, ref), /clients should be a list/);
});

test("builders that can't connect yet are known by name, but allowing one is refused with why", () => {
  for (const id of ["replit", "bolt", "v0"])
    assert.throws(() => parsePolicy({ clients: [id] }, ref), /can't connect to Kuriko yet/, id);
  // Every app on the landing page is in the list, so the file shows the whole picture.
  for (const id of ["claude-code", "codex", "lovable", "v0", "replit", "bolt", "cursor"]) assert.ok(KNOWN_CLIENTS.some((c) => c.id === id), id);
});

test("ChatGPT is allowed by its one document, and Codex's documents don't let it in", () => {
  assert.equal(allowedClient("https://chatgpt.com/oauth/client.json", ["chatgpt"]), "chatgpt");
  assert.equal(allowedClient("https://chatgpt.com/oauth/client.json", ["codex"]), null);
  assert.equal(allowedClient("https://chatgpt.com/oauth/codex/client.json", ["chatgpt"]), null);
  assert.doesNotThrow(() => parsePolicy({ clients: ["chatgpt"] }, ref));
});

test("a plan says which apps people can start or stop connecting with", () => {
  const have = parsePolicy({}, ref);
  const want = parsePolicy({ clients: ["claude-code", "codex"] }, ref);
  assert.deepEqual(diffPolicy(have, want).map(describeChange), ["people can connect with Codex", "people can no longer connect with Claude"]);
  assert.deepEqual(diffPolicy(want, want), []);
});
