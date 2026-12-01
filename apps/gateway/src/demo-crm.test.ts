import assert from "node:assert/strict";
import { test } from "node:test";
import { demoCrmFetch } from "./demo-crm.ts";

const recorder = () => {
  const urls: string[] = [];
  const f = (async (input: string | URL | Request) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return new Response("{}");
  }) as typeof fetch;
  return { urls, f };
};

test("only https://crm.demo.kuriko.test goes to the local Demo CRM, path and query kept", async () => {
  const { urls, f } = recorder();
  const go = demoCrmFetch("http://localhost:4100", f);
  await go(new URL("https://crm.demo.kuriko.test/v1/contacts?limit=100&after=1100"), { method: "GET" });
  await go("https://crm.demo.kuriko.test/v1/contacts/1001");
  assert.deepEqual(urls, ["http://localhost:4100/v1/contacts?limit=100&after=1100", "http://localhost:4100/v1/contacts/1001"]);
});

test("everything else is sent as it was", async () => {
  const { urls, f } = recorder();
  const go = demoCrmFetch("http://localhost:4100", f);
  for (const u of [
    "https://api.github.com/user/repos",
    "http://crm.demo.kuriko.test/v1/contacts", // not https
    "https://crm.demo.kuriko.test:8443/v1/contacts", // another port
    "https://evil.crm.demo.kuriko.test/v1/contacts",
    "https://crm.demo.kuriko.test.evil.example/v1/contacts",
    "https://user:pw@crm.demo.kuriko.test/v1/contacts",
  ]) await go(new URL(u));
  assert.deepEqual(urls, [
    "https://api.github.com/user/repos",
    "http://crm.demo.kuriko.test/v1/contacts",
    "https://crm.demo.kuriko.test:8443/v1/contacts",
    "https://evil.crm.demo.kuriko.test/v1/contacts",
    "https://crm.demo.kuriko.test.evil.example/v1/contacts",
    "https://user:pw@crm.demo.kuriko.test/v1/contacts",
  ]);
});
