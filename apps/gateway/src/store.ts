// What a tool's own pages can ask Kuriko for, at /t/<tool>/_kuriko/...:
//
//   sdk.js                        the browser SDK (import it with a relative path)
//   ui.css                        the shared look: tokens and components every tool links
//   me                            who is using the tool
//   people                        who can open it, with names from SSO
//   data/<connector>/<resource>   company data, as the person: list (GET) or add a row (POST),
//                                 only if their groups allow it AND the tool declared it
//   store/<collection>            list (GET) or add (POST) records
//   store/<collection>/<id>       get, update (PATCH, merges) or remove (DELETE) one record
//
// The person is whoever the tools proxy already signed in, and the tool is the one in the path, so
// a tool's code holds no credentials and can only ever reach its own records. Anyone who can open
// a tool can read its records; the tool decides what to show whom (e.g. "my follow-ups"). Changing
// them (and writing to company data through the tool) takes an editor: its owner, or someone it's
// shared with as one. Viewers only read.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { applyMasking, authorize, canEdit, canSee, resolvePrincipal, rowFilter, writeViolation, type Access, type Principal } from "@kuriko/access";
import { addRecord, allWithDirectoryTeams, countRecords, deleteRecord, getConnector, getRecord, listRecordPage, loadPolicy, people, recordAudit, updateRecord, type Sql, type Tool, type ToolRecord } from "@kuriko/db";
import { COLLECTION, FIELD, MAX_RECORD_BYTES, MAX_RECORDS_PER_TOOL, RESERVED, readCursor, recordProblems, writeCursor } from "./collections.ts";
import { ApiError, BigQueryError, ConnectorError, MAX_ROWS, NotConnectedError, SnowflakeError, type ConnectorReader } from "./connectors.ts";
import { isKitPath, serveKit } from "./ui-kit.ts";

const RECORD_ID = /^r_[0-9a-f]{12}$/;
const MAX_LIST = 500;
/** How many records the SDK's list() reads, page by page, before it stops and says so. */
const LIST_ALL = 10_000;

class StoreError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const json = (res: ServerResponse, status: number, body: unknown) =>
  void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));

/** A record as tools see it: its fields, plus Kuriko's (which win over any same-named field). */
const flat = (r: ToolRecord, names: Map<string, string>) => ({
  ...r.data,
  id: r.id,
  createdBy: r.createdBy,
  createdByName: names.get(r.createdBy) ?? null,
  createdAt: r.createdAt,
  updatedBy: r.updatedBy,
  updatedByName: names.get(r.updatedBy) ?? null,
  updatedAt: r.updatedAt,
});

/** Names from SSO for the people who created and changed these records. */
async function namesFor(sql: Sql, records: ToolRecord[]) {
  const emails = [...new Set(records.flatMap((r) => [r.createdBy, r.updatedBy]))];
  return new Map(emails.length ? (await people(sql, emails)).map((x) => [x.email, x.name]) : []);
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_RECORD_BYTES) throw new StoreError(413, `A record can be at most ${MAX_RECORD_BYTES / 1024} KB.`);
    chunks.push(c as Buffer);
  }
  let v: unknown;
  try {
    v = JSON.parse(Buffer.concat(chunks).toString() || "{}");
  } catch {
    throw new StoreError(400, "The body must be JSON.");
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new StoreError(400, "A record must be a JSON object.");
  return v as Record<string, unknown>;
}

/** The tool's own fields only: Kuriko's are dropped, and field names must be simple. */
function fields(v: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (RESERVED.has(k)) continue;
    if (!FIELD.test(k)) throw new StoreError(400, `"${k}" isn't a valid field name (letters, digits and _, starting with a letter).`);
    out[k] = x;
  }
  return out;
}

/** The record, if it fits what the tool declared for the collection (anything goes where it declared nothing). */
function fitting(data: Record<string, unknown>, tool: Tool, collection: string, mode: "add" | "change") {
  const schema = tool.collections[collection];
  const problems = schema ? recordProblems(data, schema, mode) : [];
  if (problems.length) throw new StoreError(400, `That doesn't fit ${collection}: ${problems.join("; ")}.`);
  return data;
}

export async function handleStore(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: {
    sql: Sql; p: Principal; tool: Tool; path: string; url: URL; connectors: ConnectorReader; webUrl: string; gatewayUrl: string;
    /** Something changed through the tool (for its analytics). */
    onAction?: () => void;
  },
) {
  const { sql, p, tool } = ctx;
  const acted = ctx.onAction ?? (() => {});
  try {
    // The SDK checks in while the page is visible, so analytics know someone's still here.
    if (ctx.path === "here") return void res.writeHead(204, { "cache-control": "no-store" }).end();
    const data = /^data\/([a-z0-9][a-z0-9-]*)\/([^/]+)$/.exec(ctx.path);
    if (data) return await handleData(req, res, { ...ctx, connector: data[1]!, resource: decodeURIComponent(data[2]!) });
    if (ctx.path === "sdk.js") {
      return void res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" }).end(SDK.replace("__KURIKO_WEB__", JSON.stringify(ctx.webUrl)).replace("__KURIKO_GATEWAY__", JSON.stringify(new URL(ctx.gatewayUrl).origin)));
    }
    if (isKitPath(ctx.path)) return serveKit(res, ctx.path);
    if (ctx.path === "ui.css") {
      return void res.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-cache" }).end(UI_CSS);
    }
    if (ctx.path === "me") return json(res, 200, { email: p.email, name: p.name, role: p.role, tool: tool.id, canEdit: canEdit(p, tool) });
    if (ctx.path === "people") {
      // People who can open this tool (as of their last sign-in), with their names from SSO: for
      // owner pickers and the like. Never the whole company, only who the tool is shared with.
      const policy = await loadPolicy(sql);
      const everyone = await people(sql);
      const all = await allWithDirectoryTeams(sql, everyone.map((x) => resolvePrincipal({ email: x.email, name: x.name, idpGroups: x.idpGroups }, policy)));
      const can = everyone.filter((_, i) => canSee(all[i]!, tool));
      return json(res, 200, { people: can.map(({ email, name }) => ({ email, name })) });
    }

    const [, collection, id] = /^store\/([^/]+)(?:\/([^/]+))?$/.exec(ctx.path) ?? [];
    if (!collection) throw new StoreError(404, "Nothing here. See /_kuriko/sdk.js.");
    if (!COLLECTION.test(collection)) throw new StoreError(400, "Collection names are lowercase letters, digits, - and _, starting with a letter (at most 40).");
    const audit = (action: string, target: string) => recordAudit(sql, { actor: p.email, action, target: `${tool.id}/${collection}/${target}`, result: "allowed" });
    if (req.method !== "GET" && !canEdit(p, tool)) {
      await recordAudit(sql, { actor: p.email, action: "store_write", target: `${tool.id}/${collection}`, result: "denied", detail: "viewer" });
      throw new StoreError(403, `You can view ${tool.name} but not change it. Ask its owner to make you an editor.`);
    }

    if (!id) {
      if (req.method === "GET") {
        const q = ctx.url.searchParams;
        let where: Record<string, unknown> | undefined;
        if (q.has("where")) {
          try {
            where = JSON.parse(q.get("where")!);
          } catch {
            throw new StoreError(400, "where must be a JSON object of field values.");
          }
          if (!where || typeof where !== "object" || Array.isArray(where) || Object.values(where).some((v) => v !== null && typeof v === "object"))
            throw new StoreError(400, "where matches fields exactly: { field: value, ... } with plain values.");
          for (const k of Object.keys(where)) if (!FIELD.test(k)) throw new StoreError(400, `"${k}" isn't a valid field name.`);
        }
        const order = q.get("order") ?? undefined;
        if (order && !FIELD.test(order.replace(/^-/, ""))) throw new StoreError(400, `Can't order by "${order}".`);
        const limit = Math.min(MAX_LIST, Math.max(1, Number(q.get("limit") ?? 100) || 100));
        // A page at a time: next (when there are more) is passed back as after for the page after.
        const after = q.has("after") ? readCursor(q.get("after")!, order) : undefined;
        if (after === null) throw new StoreError(400, "after isn't a next from a list in this order. Leave it out to start from the first page.");
        const page = await listRecordPage(sql, tool.id, collection, { where, order, limit, after });
        const names = await namesFor(sql, page.records);
        return json(res, 200, { records: page.records.map((r) => flat(r, names)), ...(page.next && { next: writeCursor(page.next, order) }) });
      }
      if (req.method === "POST") {
        const data = fitting(fields(await body(req)), tool, collection, "add");
        if ((await countRecords(sql, tool.id)) >= MAX_RECORDS_PER_TOOL) throw new StoreError(507, "This tool has reached its record limit.");
        const r = await addRecord(sql, tool.id, collection, `r_${randomBytes(6).toString("hex")}`, data, p.email);
        await audit("store_add", r.id);
        acted();
        return json(res, 201, flat(r, await namesFor(sql, [r])));
      }
      throw new StoreError(405, "Use GET to list or POST to add.");
    }

    if (!RECORD_ID.test(id)) throw new StoreError(404, "No such record.");
    if (req.method === "GET") {
      const r = await getRecord(sql, tool.id, collection, id);
      if (!r) throw new StoreError(404, "No such record.");
      return json(res, 200, flat(r, await namesFor(sql, [r])));
    }
    if (req.method === "PATCH") {
      const r = await updateRecord(sql, tool.id, collection, id, fitting(fields(await body(req)), tool, collection, "change"), p.email);
      if (!r) throw new StoreError(404, "No such record.");
      await audit("store_update", id);
      acted();
      return json(res, 200, flat(r, await namesFor(sql, [r])));
    }
    if (req.method === "DELETE") {
      if (!(await deleteRecord(sql, tool.id, collection, id))) throw new StoreError(404, "No such record.");
      await audit("store_remove", id);
      acted();
      return json(res, 200, { removed: id });
    }
    throw new StoreError(405, "Use GET, PATCH or DELETE.");
  } catch (e) {
    if (e instanceof StoreError) return json(res, e.status, { error: e.message });
    // The SDK opens this address in a small window; afterwards the tool can try again.
    if (e instanceof NotConnectedError) return json(res, 409, { error: e.message, connect: `${ctx.webUrl}/connect/${e.connector}` });
    if (e instanceof ApiError) return json(res, e.status === 400 || e.status === 403 || e.status === 404 || e.status === 429 ? e.status : 502, { error: e.message });
    if (e instanceof BigQueryError || e instanceof SnowflakeError) return json(res, e.status === 400 || e.status === 403 || e.status === 404 ? e.status : 502, { error: e.message });
    if (e instanceof ConnectorError) return json(res, 400, { error: e.message });
    throw e;
  }
}

/**
 * Company data through a connector, as the person using the tool. Allowed only when their groups
 * grant it (as everywhere in Kuriko) and the tool declared it when it was registered, so a tool can
 * never reach more than it said it would, nor more than the person could. Every call is audited.
 */
async function handleData(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: { sql: Sql; p: Principal; tool: Tool; url: URL; connectors: ConnectorReader; connector: string; resource: string; webUrl: string; onAction?: () => void },
) {
  const { sql, p, tool } = ctx;
  const access: Access | null = req.method === "GET" ? "read" : req.method === "POST" ? "write" : null;
  if (!access) throw new StoreError(405, "Use GET to list or POST to add a row.");
  // The tool's values for the resource's {placeholders}, as param.<name>. The audit log says which.
  const params = Object.fromEntries([...ctx.url.searchParams].filter(([k]) => k.startsWith("param.")).map(([k, v]) => [k.slice("param.".length), v]));
  const target = `${ctx.connector}/${ctx.resource}`;
  const on = Object.entries(params).map(([k, v]) => `${k}=${v.slice(0, 200)}`).join(", ");
  const audit = (result: "allowed" | "masked" | "denied", why?: string) =>
    recordAudit(sql, { actor: p.email, action: `data_${access}`, target, result, detail: [`via ${tool.id}`, on, why].filter(Boolean).join(": ") });

  if (access === "write" && !canEdit(p, tool)) {
    await audit("denied", "a viewer of the tool");
    throw new StoreError(403, `You can view ${tool.name} but not change anything through it. Ask its owner to make you an editor.`);
  }
  const declared = tool.needs.some((n) => n.connector === ctx.connector && n.resource === ctx.resource && (n.access === "write" || access === "read"));
  if (!declared) {
    await audit("denied", "not declared by the tool");
    throw new StoreError(403, `${tool.name} didn't declare that it ${access}s ${target}. Its owner can add it with register_tool.`);
  }
  const decision = authorize(p, { connector: ctx.connector, resource: ctx.resource, access });
  if (!decision.allowed) {
    await audit("denied", decision.reason);
    throw new StoreError(403, `${decision.reason}. Ask an admin for access.`);
  }
  const connector = await getConnector(sql, ctx.connector);
  if (!connector) throw new StoreError(404, `There's no data source "${ctx.connector}".`);

  if (access === "read") {
    const read = await ctx.connectors.read(connector, ctx.resource, p.email, rowFilter(p, ctx.connector, ctx.resource) ?? null, params);
    const r = applyMasking(p, ctx.connector, ctx.resource, read.rows);
    if (!r.ok) {
      // A mask in policy.yaml that names no field: in the audit log, where an admin will look.
      await audit("denied", r.reason);
      throw new StoreError(403, r.reason);
    }
    const notes = [r.limited && "rows limited by policy", read.truncated && `cut off at ${MAX_ROWS} rows`].filter(Boolean).join("; ");
    await audit(r.masked.length ? "masked" : "allowed", notes || undefined);
    return json(res, 200, { rows: r.rows, masked: r.masked, limited: r.limited, truncated: read.truncated });
  }
  const values = await body(req);
  // A row rule on a write grant decides which rows someone may add (a rep adds deals only as themselves).
  const refused = writeViolation(p, ctx.connector, ctx.resource, values);
  if (refused) {
    await audit("denied", refused);
    throw new StoreError(403, refused);
  }
  const row = await ctx.connectors.write(connector, ctx.resource, values, p.email, params);
  await audit("allowed");
  ctx.onAction?.();
  return json(res, 201, row);
}

/** The shared stylesheet (ui.css next to this file), so every tool looks like part of one product. */
const UI_CSS = readFileSync(new URL("./ui.css", import.meta.url), "utf8");

/** The browser SDK. Served from the tool's own address, so it calls Kuriko with the person's sign-in. */
export const SDK = `// Kuriko's SDK for a tool's pages. Import it relative to the page:
//   import { kuriko } from "./_kuriko/sdk.js";
//   kuriko.displayName("jane.doe@acme.com")              // "Jane Doe": for showing people stored by email
//   const me = await kuriko.me();                       // { email, name, role, canEdit }, name from SSO;
//   // canEdit is false for people the tool is shared with as viewers: hide add/edit/remove for them
//   list.innerHTML = kuriko.html\`<li>\${c.name}</li>\`;   // values are escaped: never put records or
//   // company data into innerHTML any other way (they hold what anyone typed or Claude found on the web)
//   const team = await kuriko.people();                 // [{ email, name }]: who can open this tool
//   const deals = kuriko.data("crm", "deals");         // company data, as the person using the tool
//   await deals.add({ name: "Acme renewal", stage: "intro" }); // only if declared by the tool AND allowed
//   const { rows, masked, truncated } = await deals.list(); // every row you may see, up to 10,000;
//   // truncated is true only if there were more (show a note), so there's no paging to do
//   const cells = kuriko.data("gsheets", "cells", { spreadsheet: id, range: "Sheet1!A:ZZ" }); // for a resource that takes values
//   // Per-person sources (each person's own account) need the person to connect once. list() and
//   // add() then fail with e.connect set; call kuriko.connect(e) from a click, then try again:
//   try { rows = (await mine.list()).rows } catch (e) { if (e.connect) showButton(() => kuriko.connect(e).then(load)); }
//   const contacts = kuriko.collection("contacts");
//   const c = await contacts.add({ name: "Ana", status: "contacted" });
//   await contacts.list({ where: { status: "replied" }, order: "-createdAt", limit: 50 });
//   // list() gives every matching record (up to 10,000; limit for fewer). For more, page through:
//   const { records, next } = await contacts.page({ order: "-createdAt", limit: 500 }); // then { ..., after: next }
//   await contacts.update(c.id, { status: "replied" });  // merges; null removes a field
//   await contacts.remove(c.id);
//   const stop = contacts.watch({ order: "-updatedAt" }, (records) => render(records)); // live: others' changes too
// Every record also has id, createdBy, createdByName, createdAt, updatedBy, updatedByName and
// updatedAt, filled in by Kuriko (names from SSO).
const base = new URL("./", import.meta.url).href;
const web = __KURIKO_WEB__;
// Connecting finishes on the gateway's own address, which tells this page how it went.
const gateway = __KURIKO_GATEWAY__;

async function call(path, init = {}) {
  const res = await fetch(base + path, { credentials: "same-origin", ...init, headers: { "content-type": "application/json", ...init.headers } });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) location.reload(); // signed out: reloading signs in again
  if (!res.ok) throw Object.assign(new Error(body.error || "Kuriko: " + res.status), body.connect ? { connect: body.connect } : {});
  return body;
}

// Checking in every 30 seconds while the page is visible tells the tool's analytics someone's using
// it (only that: nothing about what's on the page).
const here = () => document.visibilityState === "visible" && fetch(base + "here", { credentials: "same-origin", cache: "no-store" }).catch(() => {});
if (typeof document !== "undefined") {
  setInterval(here, 30000);
  document.addEventListener("visibilitychange", here);
}

const safe = Symbol("kuriko.html");

export const kuriko = {
  // Opens the connect window for a per-person source (call it from a click, or browsers block it).
  // Resolves true once connected, false if the person closed it without connecting.
  connect(source) {
    const url = typeof source === "string" ? web + "/connect/" + encodeURIComponent(source) : source && source.connect;
    if (!url) return Promise.reject(new Error("kuriko.connect needs a source id, or the error from list() or add()"));
    const w = window.open(url, "kuriko-connect", "popup,width=520,height=680");
    if (!w) return Promise.reject(new Error("The browser blocked the connect window; call kuriko.connect from a click."));
    return new Promise((resolve) => {
      const done = (ok) => { clearInterval(timer); window.removeEventListener("message", onMessage); resolve(ok); };
      const onMessage = (e) => { if (e.origin === gateway && e.source === w && e.data && e.data.kuriko === "connect") done(!!e.data.connected); };
      window.addEventListener("message", onMessage);
      const timer = setInterval(() => { if (w.closed) done(false); }, 500);
    });
  },
  me: () => call("me"),
  people: () => call("people").then((r) => r.people),
  data(connector, resource, params = {}) {
    const q = new URLSearchParams(Object.entries(params).map(([k, v]) => ["param." + k, String(v)]));
    const at = "data/" + encodeURIComponent(connector) + "/" + encodeURIComponent(resource) + (q.size ? "?" + q : "");
    return {
      list: () => call(at),
      add: (row) => call(at, { method: "POST", body: JSON.stringify(row) }),
    };
  },
  // A tag for HTML templates: every value is escaped (lists are joined, kuriko.html results kept as
  // they are), so text from records and data sources shows as text and never runs as code.
  html(strings, ...values) {
    const esc = (v) =>
      v && v[safe] ? v.value
      : Array.isArray(v) ? v.map(esc).join("")
      : String(v ?? "").replace(/[&<>"'\\x60]/g, (c) => "&#" + c.charCodeAt(0) + ";");
    const value = strings.reduce((out, s, i) => out + s + (i < values.length ? esc(values[i]) : ""), "");
    return { [safe]: true, value, toString: () => value };
  },
  // A fallback for showing someone you only have an email for; prefer names from people().
  displayName: (email) =>
    String(email ?? "").split("@")[0].split(/[._-]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" "),
  collection(name) {
    const at = (id) => "store/" + name + (id ? "/" + encodeURIComponent(id) : "");
    const page = ({ where, order, limit, after } = {}) => {
      const q = new URLSearchParams();
      if (where) q.set("where", JSON.stringify(where));
      if (order) q.set("order", order);
      if (limit) q.set("limit", String(limit));
      if (after) q.set("after", after);
      return call(at() + (q.size ? "?" + q : ""));
    };
    return {
      add: (record) => call(at(), { method: "POST", body: JSON.stringify(record) }),
      get: (id) => call(at(id)),
      // Every record that matches (up to ${LIST_ALL}), or the first limit of them: no paging to do.
      async list({ where, order, limit } = {}) {
        const want = Math.min(limit || ${LIST_ALL}, ${LIST_ALL});
        const records = [];
        let after;
        do {
          const r = await page({ where, order, limit: Math.min(${MAX_LIST}, want - records.length), after });
          records.push(...r.records);
          after = r.next;
        } while (after && records.length < want);
        if (after && !limit) console.warn("Kuriko: " + name + " has more than ${LIST_ALL} matching records; list() gave the first ${LIST_ALL}. Use page() to read the rest.");
        return records;
      },
      // One page ({ records, next }, up to ${MAX_LIST} records). Pass next back as after for the page
      // after it; there's no next on the last page.
      page,
      update: (id, patch) => call(at(id), { method: "PATCH", body: JSON.stringify(patch) }),
      remove: (id) => call(at(id), { method: "DELETE" }),
      // Calls back with the records now, and again whenever they change (including other people's
      // changes). Checks every few seconds while the page is visible. Returns a function that stops it.
      watch(query, onChange, { every = 3000 } = {}) {
        let last = null, timer = null, stopped = false;
        const check = async () => {
          if (stopped || document.visibilityState !== "visible") return;
          try {
            const records = await this.list(query);
            const now = JSON.stringify(records);
            if (now !== last) { last = now; onChange(records); }
          } catch (e) { console.warn("Kuriko watch:", e); }
        };
        const onVisible = () => document.visibilityState === "visible" && check();
        document.addEventListener("visibilitychange", onVisible);
        check();
        timer = setInterval(check, every);
        return () => { stopped = true; clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
      },
    };
  },
};
`;
