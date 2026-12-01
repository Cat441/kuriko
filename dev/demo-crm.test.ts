import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { apiConfig, bindParams, checkApi, type ApiResource } from "@kuriko/access";
import { demoCrmFetch } from "../apps/gateway/src/demo-crm.ts";
import { createJsonApi } from "../apps/gateway/src/json-api.ts";
import { createDemoCrm, DEMO_CRM_KEY, OWNERS, seedData, type Row } from "./demo-crm.ts";

let server: Server;
let base: string;
const call = async (method: string, path: string, body?: unknown, key = DEMO_CRM_KEY) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, unknown>) };
};

before(async () => {
  server = createServer(createDemoCrm());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

describe("demo CRM", () => {
  test("its data is the same every time, with unique emails and owners from the realm", () => {
    const a = seedData(Date.UTC(2026, 0, 1));
    const b = seedData(Date.UTC(2026, 0, 1));
    assert.deepEqual([...a.contacts.values()], [...b.contacts.values()]);
    const contacts = [...a.contacts.values()];
    assert.equal(new Set(contacts.map((c) => c.properties.email)).size, contacts.length);
    assert.ok(contacts.every((c) => OWNERS.includes(c.properties.owner as string)));
    assert.ok(OWNERS.every((o) => contacts.some((c) => c.properties.owner === o)), "everyone owns some contacts");
  });

  test("needs the API key", async () => {
    assert.equal((await call("GET", "/v1/contacts", undefined, "wrong")).status, 401);
    assert.equal((await fetch(`${base}/v1/contacts`)).status, 401);
  });

  test("lists contacts a page at a time, with a cursor to the next", async () => {
    const seen: Row[] = [];
    let path = "/v1/contacts?limit=100";
    for (;;) {
      const { status, body } = await call("GET", path);
      assert.equal(status, 200);
      seen.push(...(body!.results as Row[]));
      const next = (body!.paging as { next?: { after: string } } | undefined)?.next?.after;
      if (!next) break;
      path = `/v1/contacts?limit=100&after=${next}`;
    }
    assert.equal(seen.length, 240);
    assert.equal(new Set(seen.map((r) => r.id)).size, 240);
  });

  test("adds, reads, changes and removes a contact", async () => {
    const added = await call("POST", "/v1/contacts", { properties: { email: "new@acme.test", firstname: "New", owner: "dan@kuriko.test" } });
    assert.equal(added.status, 201);
    const id = added.body!.id as string;
    assert.equal(((await call("GET", `/v1/contacts/${id}`)).body!.properties as Row["properties"]).firstname, "New");

    const changed = await call("PATCH", `/v1/contacts/${id}`, { properties: { lifecycle_stage: "customer" } });
    assert.deepEqual((changed.body!.properties as Row["properties"]), { email: "new@acme.test", firstname: "New", owner: "dan@kuriko.test", lifecycle_stage: "customer" });

    assert.equal((await call("DELETE", `/v1/contacts/${id}`)).status, 204);
    assert.equal((await call("GET", `/v1/contacts/${id}`)).status, 404);
  });

  test("refuses what it doesn't do", async () => {
    assert.equal((await call("POST", "/v1/contacts", { properties: { firstname: "No email" } })).status, 400);
    assert.equal((await call("POST", "/v1/contacts", { name: "not properties" })).status, 400);
    assert.equal((await call("DELETE", "/v1/companies/501")).status, 405);
    assert.equal((await call("GET", "/v1/deals")).status, 404);
    assert.equal((await call("GET", "/v1/contacts/1001/notes")).status, 404);
  });

  test("never writes to Object.prototype", async () => {
    await call("PATCH", "/v1/contacts/1001", JSON.parse('{"properties": {"__proto__": {"polluted": "yes"}}}'));
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });
});

// The dev policy's Demo CRM source (dev/seed.sql), read and changed through the gateway's own API client,
// with requests for https://crm.demo.kuriko.test sent here the way the local gateway sends them.
describe("the dev policy's Demo CRM source", () => {
  const seeded = async () => {
    const sql = readFileSync(new URL("./seed.sql", import.meta.url), "utf8");
    const checked = checkApi(JSON.parse(/'connectors\/demo-crm', '([\s\S]*?)'\);/.exec(sql)![1]!.replaceAll("''", "'")), "crm", false);
    assert.deepEqual(checked.problems, []);
    const cfg = apiConfig(checked.config);
    return { cfg, api: createJsonApi("Demo CRM", cfg, { secret: DEMO_CRM_KEY }, demoCrmFetch(base)) };
  };
  const bound = (r: ApiResource, id: string, use: "item" | "update" | "remove") => {
    const b = bindParams(r, { id }, use);
    assert.ok("resource" in b, JSON.stringify(b));
    return b.resource;
  };

  test("lists every contact across pages, with plain field names only", async () => {
    const { cfg, api } = await seeded();
    const { rows } = await api.list("contacts", cfg.resources.contacts!);
    assert.ok(rows.length >= 239, `${rows.length} contacts`);
    assert.deepEqual(Object.keys(rows[0]!).sort(), ["company", "email", "first_name", "id", "job_title", "last_contacted", "last_name", "owner", "phone", "stage", "updated_at"]);
    const companies = (await api.list("companies", cfg.resources.companies!)).rows;
    assert.equal(companies.length, 40);
  });

  test("adds, changes and removes a contact", async () => {
    const { cfg, api } = await seeded();
    const contacts = cfg.resources.contacts!;
    const added = await api.add("contacts", contacts, { first_name: "Ada", email: "ada@acme.test", owner: "dan@kuriko.test" });
    assert.equal(added.first_name, "Ada");
    const id = String(added.id);
    const changed = await api.update("contacts", bound(contacts, id, "update"), { stage: "customer" });
    assert.equal(changed?.stage, "customer");
    assert.equal(changed?.first_name, "Ada", "a change leaves other fields as they were");
    assert.equal((await api.item("contacts", bound(contacts, id, "item"))).owner, "dan@kuriko.test");
    await api.remove("contacts", bound(contacts, id, "remove"));
    await assert.rejects(api.item("contacts", bound(contacts, id, "item")));
  });
});
