// What a tool's records may hold. A tool's owner can declare the fields of each collection in
// register_tool (stored as tools.collections, migrations/0020). A declared collection only takes
// records that fit, whether they come from the tool's pages or from Claude (add_tool_records), and
// Claude reads the declaration to learn the shape, even while the collection is empty.
// Collections nobody declared take any fields from the tool's pages, as before; Claude may add to
// them only with fields their existing records already use (see knownFields).
//
// No I/O here: callers load the tool and records and pass them in.
import { z } from "zod";
import type { CollectionSchema, CollectionSchemas, FieldType } from "@kuriko/db";

export const COLLECTION = /^[a-z][a-z0-9_-]{0,39}$/;
export const FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
/** Filled in by Kuriko; a tool can't set them. */
export const RESERVED = new Set(["id", "createdBy", "createdByName", "createdAt", "updatedBy", "updatedByName", "updatedAt"]);
export const MAX_RECORD_BYTES = 64 * 1024;
export const MAX_RECORDS_PER_TOOL = 100_000;
/** How many records Claude adds in one call, so one request (or text steering it) can't flood a tool. */
export const MAX_ADD = 100;
/** How many records one person adds from Claude in 24 hours, across every tool. */
export const MAX_ADDS_PER_DAY = 1000;
/** How many records one person changes from Claude in 24 hours, across every tool (undone ones count). */
export const MAX_CHANGES_PER_DAY = 1000;

/**
 * A page's next, opaque to whoever pages (Claude, or a tool's page): where the page ended, and the
 * order it was read in, so it's only taken back for that order. Base64url JSON.
 */
export function writeCursor(c: { key: string | null; id: string }, order = "-createdAt"): string {
  return Buffer.from(JSON.stringify([c.key, c.id, order])).toString("base64url");
}

const TIME = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d{1,6})?[+-]\d\d(:\d\d)?$/;

/** The cursor in a next this order gave, or null for anything else. */
export function readCursor(s: string, order = "-createdAt"): { key: string | null; id: string } | null {
  try {
    const [key, id, was] = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
    if (was !== order || typeof id !== "string" || !/^r_[0-9a-f]{12}$/.test(id)) return null;
    // Times are never empty, and go back into the query as timestamps.
    const time = /^-?(createdAt|updatedAt)$/.test(order);
    if (time ? !(typeof key === "string" && TIME.test(key)) : !(key === null || (typeof key === "string" && key.length <= MAX_RECORD_BYTES))) return null;
    return { key, id };
  } catch {
    return null;
  }
}

const MAX_COLLECTIONS = 20;
const MAX_FIELDS = 60;
const MAX_CHOICES = 50;

const fieldType = z.union([
  z.enum(["string", "number", "boolean", "date", "list"]),
  z.array(z.string().min(1).max(100)).min(1).max(MAX_CHOICES).describe("The only values the field may take"),
]);

/** register_tool's `collections`. */
export const collectionsInput = z
  .record(
    z.string(),
    z.object({
      fields: z.record(z.string(), fieldType),
      required: z.array(z.string()).optional(),
    }),
  )
  .superRefine((all, ctx) => {
    if (Object.keys(all).length > MAX_COLLECTIONS) ctx.addIssue({ code: "custom", message: `At most ${MAX_COLLECTIONS} collections.` });
    for (const [name, c] of Object.entries(all)) {
      if (!COLLECTION.test(name)) ctx.addIssue({ code: "custom", path: [name], message: `"${name}": collection names are lowercase letters, digits, - and _, starting with a letter (at most 40).` });
      const fields = Object.keys(c.fields);
      for (const f of fields)
        if (!FIELD.test(f)) ctx.addIssue({ code: "custom", path: [name, "fields", f], message: `"${f}": field names are letters, digits and _, starting with a letter or _ (at most 40).` });
      if (!fields.length) ctx.addIssue({ code: "custom", path: [name, "fields"], message: "Declare at least one field." });
      if (fields.length > MAX_FIELDS) ctx.addIssue({ code: "custom", path: [name, "fields"], message: `At most ${MAX_FIELDS} fields.` });
      for (const f of fields)
        if (RESERVED.has(f)) ctx.addIssue({ code: "custom", path: [name, "fields", f], message: `${f} is filled in by Kuriko on every record; don't declare it.` });
      for (const r of c.required ?? [])
        if (!(r in c.fields)) ctx.addIssue({ code: "custom", path: [name, "required"], message: `"${r}" is required but isn't one of the fields.` });
    }
  })
  .describe(
    'The fields each kuriko.collection(name) holds: { people: { fields: { name: "string", email: "string", stage: ["lead", "contacted"] }, required: ["name"] } }. ' +
      'Kinds: string, number, boolean, date (an ISO date like "2026-11-23"), list (of strings), or the values allowed. ' +
      "A declared collection only takes records that fit, and Claude can see its shape even while it's empty. Leave it out to keep what's declared; {} removes every declaration.",
  );

const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

function fits(type: FieldType, v: unknown): boolean {
  if (Array.isArray(type)) return typeof v === "string" && type.includes(v);
  switch (type) {
    case "string": return typeof v === "string";
    case "number": return typeof v === "number" && Number.isFinite(v);
    case "boolean": return typeof v === "boolean";
    case "date": return typeof v === "string" && DATE.test(v) && !Number.isNaN(Date.parse(v));
    case "list": return Array.isArray(v) && v.every((x) => typeof x === "string");
  }
}

const describe = (type: FieldType) => (Array.isArray(type) ? `one of ${type.map((x) => JSON.stringify(x)).join(", ")}` : type === "date" ? 'a date like "2026-11-23"' : type === "list" ? "a list of strings" : `a ${type}`);

const blank = (v: unknown) => v === undefined || v === null || (typeof v === "string" && !v.trim());

/**
 * Why a record doesn't fit its collection's declaration (empty if it does). An add must have every
 * required field; a change (merged into what's there) only checks the fields it sets, and can't
 * remove a required one. null leaves a field empty. Kuriko's own fields are ignored: it sets them.
 */
export function recordProblems(data: Record<string, unknown>, schema: CollectionSchema, mode: "add" | "change"): string[] {
  const problems: string[] = [];
  for (const [k, v] of Object.entries(data)) {
    if (RESERVED.has(k)) continue;
    const type = schema.fields[k];
    if (!type) problems.push(`"${k}" isn't one of its fields (${Object.keys(schema.fields).join(", ")})`);
    else if (v !== null && !fits(type, v)) problems.push(`"${k}" must be ${describe(type)}`);
  }
  for (const r of schema.required ?? []) {
    if (mode === "add" ? blank(data[r]) : r in data && blank(data[r])) problems.push(`"${r}" is required`);
  }
  return problems;
}

/** The fields records already use, for collections nobody declared: the shape Claude must keep to. */
export function knownFields(records: { data: Record<string, unknown> }[]): string[] {
  return [...new Set(records.flatMap((r) => Object.keys(r.data)))].filter((k) => !RESERVED.has(k)).sort();
}

/** A declaration as Claude sees it in read_tool_records. */
export function shapeOf(schema: CollectionSchema) {
  return { fields: schema.fields, ...(schema.required?.length && { required: schema.required }) };
}

/** Collections a tool's code uses (kuriko.collection("name")), as far as a plain look at its text can tell. */
export function collectionsUsed(files: { path: string; content: Buffer | string }[]): string[] {
  const names = new Set<string>();
  for (const f of files) {
    if (!/\.(html?|m?js|jsx|tsx?)$/i.test(f.path)) continue;
    const text = typeof f.content === "string" ? f.content : f.content.toString("utf8");
    for (const m of text.matchAll(/\bcollection\(\s*["'`]([a-z][a-z0-9_-]{0,39})["'`]/g)) names.add(m[1]!);
  }
  return [...names].sort();
}

/**
 * A note for the builder's Claude when the code uses collections its declaration doesn't cover: a
 * nudge (like unstyledPages), since saving into an undeclared collection still works.
 */
export function undeclaredCollections(files: { path: string; content: Buffer | string }[], declared: CollectionSchemas): { collections?: string } {
  const missing = collectionsUsed(files).filter((c) => !(c in declared));
  if (!missing.length) return {};
  const list = missing.map((c) => `"${c}"`).join(", ");
  return {
    collections:
      `The tool saves into ${list} without declaring ${missing.length === 1 ? "its" : "their"} fields. Declare them with register_tool's collections ` +
      "(keep needs as they are), so records keep one shape and Claude can add to them when someone asks, even while they're empty.",
  };
}

/**
 * A note when a page builds HTML from values with innerHTML (or outerHTML, insertAdjacentHTML,
 * document.write) and a template literal, without kuriko.html: whatever a record holds would run as
 * code for everyone who opens the tool. A plain look at the text, so a nudge, never a refusal.
 */
export function unescapedHtml(files: { path: string; content: Buffer | string }[]): { html?: string } {
  const risky = /(\.(innerHTML|outerHTML)\s*\+?=|insertAdjacentHTML\s*\([^,]*,|document\.write\s*\()\s*`[^`]*\$\{/;
  const found: string[] = [];
  for (const f of files) {
    if (!/\.(html?|m?js|jsx|tsx?)$/i.test(f.path)) continue;
    const text = typeof f.content === "string" ? f.content : f.content.toString("utf8");
    if (risky.test(text)) found.push(f.path);
  }
  if (!found.length) return {};
  return {
    html:
      `${found.join(", ")} ${found.length === 1 ? "puts" : "put"} values into innerHTML with a plain template. Records and company data hold what anyone typed, so markup in them ` +
      "would run for everyone who opens the tool. Use kuriko.html`...${value}...` (it escapes every value) or textContent, then deploy again.",
  };
}

export type { CollectionSchemas };
