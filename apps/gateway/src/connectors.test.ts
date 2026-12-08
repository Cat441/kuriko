import { test } from "node:test";
import assert from "node:assert/strict";
import type { Secrets } from "@kuriko/adapter-core";
import type { Connector } from "@kuriko/db";
import { createConnectorReader, MAX_ROWS, NotConnectedError } from "./connectors.ts";
import type { Connections } from "./connections.ts";

const contacts: Connector = { id: "bq-outreach", name: "Outreach", kind: "bigquery", credentialMode: "identity", secretRef: null, config: { dataset: "outreach" } };
const noSecrets = { read: async () => { throw new Error("no secrets here"); } } as unknown as Secrets;

/** A BigQuery table of `size` rows, served 3,000 rows a page as BigQuery would. */
function reader(size: number) {
  return createConnectorReader(noSecrets, {
    bigquery: { project: "kuriko-1", fetch: async (url) => {
      if (url.endsWith("/tables/contacts")) return Response.json({ type: "TABLE", schema: { fields: [{ name: "n", type: "INTEGER" }] } });
      const u = new URL(url);
      const from = Number(u.searchParams.get("pageToken") ?? 0);
      const to = Math.min(size, from + Math.min(3000, Number(u.searchParams.get("maxResults"))));
      return Response.json({ rows: Array.from({ length: to - from }, (_, i) => ({ f: [{ v: String(from + i) }] })), ...(to < size ? { pageToken: String(to) } : {}) });
    } },
  });
}

test("BigQuery without the cloud's identity says it needs Google Cloud", async () => {
  await assert.rejects(createConnectorReader(noSecrets).read(contacts, "contacts"), /needs Kuriko running on Google Cloud/);
});

test("a read hands over every row, not just the first page", async () => {
  const r = await reader(900).read(contacts, "contacts");
  assert.equal(r.rows.length, 900);
  assert.equal(r.truncated, false);
});

test("exactly MAX_ROWS rows isn't truncated; one more is, and says so instead of dropping it quietly", async () => {
  const exact = await reader(MAX_ROWS).read(contacts, "contacts");
  assert.deepEqual([exact.rows.length, exact.truncated], [MAX_ROWS, false]);
  const over = await reader(MAX_ROWS + 5000).read(contacts, "contacts");
  assert.deepEqual([over.rows.length, over.truncated], [MAX_ROWS, true]);
  assert.equal(over.rows.at(-1)!.n, MAX_ROWS - 1);
});

test("a per-person api source reads with the person's own token; a token the API refuses means connecting again", async () => {
  const hubspot: Connector = {
    id: "hubspot-mine", name: "HubSpot", kind: "api", credentialMode: "delegated", secretRef: "projects/acme-1/secrets/hubspot-oauth",
    config: { base_url: "https://api.hubapi.com", resources: { contacts: { path: "/crm/v3/objects/contacts", rows: "results" } }, oauth: {} },
  };
  const tokens: Record<string, string> = { "ana@acme.com": "ana-token", "bo@acme.com": "stale" };
  const disconnected: string[] = [];
  const connections = {
    token: async (_c: Connector, email: string) => tokens[email]!,
    disconnect: async (_id: string, email: string) => (disconnected.push(email), true),
  } as unknown as Connections;
  const r = createConnectorReader(noSecrets, {
    connections,
    apiFetch: (async (_url: string, init: RequestInit) => {
      const auth = (init.headers as Record<string, string>).authorization;
      return auth === "Bearer ana-token" ? Response.json({ results: [{ email: "x@y.com" }] }) : Response.json({ message: "expired" }, { status: 401 });
    }) as unknown as typeof fetch,
  });
  assert.deepEqual((await r.read(hubspot, "contacts", "ana@acme.com")).rows, [{ email: "x@y.com" }]);
  await assert.rejects(r.read(hubspot, "contacts", "bo@acme.com"), NotConnectedError);
  assert.deepEqual(disconnected, ["bo@acme.com"]);
  await assert.rejects(r.write(hubspot, "contacts", { a: 1 }, "ana@acme.com"), /read-only/);
});

test("a shared api source is checked before saving: one page of each resource, and the fields it has", async () => {
  const c: Connector = {
    id: "acme", name: "Acme", kind: "api", credentialMode: "service", secretRef: "projects/acme-1/secrets/acme-key",
    config: { base_url: "https://api.acme.com", resources: { deals: { path: "/deals", rows: "data", next: { page: "page" } } } },
  };
  const urls: string[] = [];
  const secrets = { read: async () => "key\n" } as unknown as Secrets;
  const r = createConnectorReader(secrets, {
    apiFetch: (async (url: string) => (urls.push(url), Response.json({ data: [{ id: 1, name: "Northwind" }] }))) as unknown as typeof fetch,
  });
  assert.deepEqual(await r.check(c), { deals: ["id", "name"] });
  assert.deepEqual(urls, ["https://api.acme.com/deals"]);
});

test("a per-person api resource that takes values: the address is the tool's, the checks are Kuriko's", async () => {
  const gsheets: Connector = {
    id: "gsheets", name: "Google Sheets", kind: "api", credentialMode: "delegated", secretRef: "projects/acme-1/secrets/oauth",
    config: {
      base_url: "https://sheets.googleapis.com/v4",
      oauth: {},
      resources: {
        cells: {
          path: "/spreadsheets/{spreadsheet}/values/{range}",
          params: { spreadsheet: "[A-Za-z0-9_-]{20,100}", range: "[^/\\\\?#]{1,200}" },
          rows: "values",
          add: { path: "/spreadsheets/{spreadsheet}/values:batchUpdate" },
        },
      },
    },
  };
  const calls: { url: string; method: string; body: unknown }[] = [];
  let tokens = 0;
  const r = createConnectorReader(noSecrets, {
    connections: { token: async () => (tokens++, "ana-token") } as unknown as Connections,
    apiFetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, method: String(init.method), body: init.body ? JSON.parse(String(init.body)) : undefined });
      return Response.json({ values: [["a", "b"]], totalUpdatedCells: 1 });
    }) as unknown as typeof fetch,
  });
  const id = "1AbCdEfGhIjKlMnOpQrStUvWxYz";
  const read = await r.read(gsheets, "cells", "ana@acme.com", null, { spreadsheet: id, range: "Sheet1!A:B" });
  assert.deepEqual(read.rows, [{ value: ["a", "b"] }]);
  assert.equal(calls[0]!.url, `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/Sheet1!A%3AB`);

  const edit = { valueInputOption: "RAW", data: [{ range: "Sheet1!B2", values: [["new"]] }] };
  await r.write(gsheets, "cells", edit, "ana@acme.com", { spreadsheet: id });
  assert.equal(calls[1]!.url, `https://sheets.googleapis.com/v4/spreadsheets/${id}/values:batchUpdate`);
  assert.equal(calls[1]!.method, "POST");
  assert.deepEqual(calls[1]!.body, edit);

  // Refused before anyone's token is used.
  const before = tokens;
  await assert.rejects(r.read(gsheets, "cells", "ana@acme.com", null, { spreadsheet: "../../../drive/v3/files", range: "A:B" }), /isn't a value it accepts/);
  await assert.rejects(r.read(gsheets, "cells", "ana@acme.com"), /needs "spreadsheet"/);
  assert.equal(tokens, before);
  assert.equal(calls.length, 2);
});
