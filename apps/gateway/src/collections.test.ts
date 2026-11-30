import { test } from "node:test";
import assert from "node:assert/strict";
import { collectionsInput, collectionsUsed, knownFields, readCursor, recordProblems, undeclaredCollections, writeCursor } from "./collections.ts";

const people = {
  fields: { name: "string", email: "string", employees: "number", warm: "boolean", met: "date", tags: "list", stage: ["lead", "contacted"] },
  required: ["name"],
} as const satisfies Parameters<typeof recordProblems>[1];
const schema = { ...people, fields: { ...people.fields, stage: [...people.fields.stage] }, required: [...people.required] };

test("a record that fits its declaration has no problems", () => {
  assert.deepEqual(recordProblems({ name: "Ana", email: "ana@acme.test", employees: 40, warm: true, met: "2026-11-23", tags: ["fintech"], stage: "lead" }, schema, "add"), []);
  assert.deepEqual(recordProblems({ name: "Ana", met: "2026-11-23T09:30:00Z", email: null }, schema, "add"), []); // null leaves a field empty
  assert.deepEqual(recordProblems({ name: "Ana", id: "r_forged", createdBy: "x@evil.test" }, schema, "add"), []); // Kuriko's own fields: it sets them
});

test("unknown fields, wrong kinds and values outside the choices are each named", () => {
  const problems = recordProblems({ name: "Ana", linkedin: "x", employees: "40", warm: "yes", met: "last week", tags: "fintech", stage: "won" }, schema, "add");
  assert.equal(problems.length, 6);
  assert.match(problems[0]!, /"linkedin" isn't one of its fields \(name, email/);
  assert.match(problems.join("|"), /"employees" must be a number/);
  assert.match(problems.join("|"), /"met" must be a date/);
  assert.match(problems.join("|"), /"stage" must be one of "lead", "contacted"/);
  assert.deepEqual(recordProblems({ name: "Ana", employees: Number.NaN }, schema, "add"), ['"employees" must be a number']);
});

test("required fields: an add needs them, a change only can't empty them", () => {
  assert.deepEqual(recordProblems({ email: "a@b.test" }, schema, "add"), ['"name" is required']);
  assert.deepEqual(recordProblems({ name: "  " }, schema, "add"), ['"name" is required']);
  assert.deepEqual(recordProblems({ stage: "contacted" }, schema, "change"), []);
  assert.deepEqual(recordProblems({ name: null }, schema, "change"), ['"name" is required']);
});

test("declarations are checked when they're registered", () => {
  assert.ok(collectionsInput.safeParse({ people: schema }).success);
  assert.ok(collectionsInput.safeParse({}).success); // removes every declaration
  const bad = (v: unknown) => collectionsInput.safeParse(v).error?.issues.map((i) => i.message).join("|") ?? "";
  assert.match(bad({ People: { fields: { name: "string" } } }), /collection names are lowercase/);
  assert.match(bad({ people: { fields: {} } }), /at least one field/);
  assert.match(bad({ people: { fields: { createdBy: "string" } } }), /filled in by Kuriko/);
  assert.match(bad({ people: { fields: { name: "string" }, required: ["email"] } }), /"email" is required but isn't one of the fields/);
  assert.ok(!collectionsInput.safeParse({ people: { fields: { name: "text" } } }).success);
  assert.ok(!collectionsInput.safeParse({ people: { fields: { "full name": "string" } } }).success);
});

test("without a declaration, the shape is what records already hold", () => {
  assert.deepEqual(knownFields([{ data: { name: "Ana", stage: "lead" } }, { data: { name: "Ben", note: "x", id: "r_1" } }]), ["name", "note", "stage"]);
  assert.deepEqual(knownFields([]), []);
});

test("collections a tool's code saves into, and a note for the ones it didn't declare", () => {
  const files = [
    { path: "index.html", content: `<script type="module">const c = kuriko.collection("people"); kuriko.collection( 'notes' )</script>` },
    { path: "app.js", content: Buffer.from("kuriko.collection(`deals`).add({})") },
    { path: "logo.png", content: Buffer.from('collection("ignored")') },
  ];
  assert.deepEqual(collectionsUsed(files), ["deals", "notes", "people"]);
  assert.deepEqual(undeclaredCollections(files, { people: schema, notes: schema, deals: schema }), {});
  assert.match(undeclaredCollections(files, { people: schema }).collections ?? "", /saves into "deals", "notes" without declaring their fields/);
});

test("dates must be real dates in the ISO form, and lists only hold text", () => {
  for (const met of ["2026-13-45", "2026-02-30T25:00:00Z", "Nov 25 2026", "25/11/2026", "2026-11-25 09:30"])
    assert.match(recordProblems({ name: "Ana", met }, schema, "add").join("|"), /^"met" must be a date like "2026-11-23"$/, met);
  for (const met of ["2026-11-25", "2026-11-25T09:30", "2026-11-25T09:30:00.123+05:30"]) assert.deepEqual(recordProblems({ name: "Ana", met }, schema, "add"), [], met);
  assert.match(recordProblems({ name: "Ana", tags: ["fintech", 7] }, schema, "add").join("|"), /^"tags" must be a list/);
  assert.deepEqual(recordProblems({ name: "Ana", tags: [] }, schema, "add"), []);
});

test("a tool declares at most 20 collections of at most 60 fields each", () => {
  const fields = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, "string"]));
  const collections = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i}`, { fields: { name: "string" } }]));
  assert.ok(collectionsInput.safeParse(collections(20)).success);
  assert.match(collectionsInput.safeParse(collections(21)).error?.issues.map((i) => i.message).join("|") ?? "", /At most 20 collections/);
  assert.ok(collectionsInput.safeParse({ people: { fields: fields(60) } }).success);
  assert.match(collectionsInput.safeParse({ people: { fields: fields(61) } }).error?.issues.map((i) => i.message).join("|") ?? "", /At most 60 fields/);
});

test("a page's next is only taken back for the order it was read in", () => {
  const at = { key: "2026-11-30 12:00:00.123456+00", id: "r_0123456789ab" };
  assert.deepEqual(readCursor(writeCursor(at)), at); // newest first by default
  assert.deepEqual(readCursor(writeCursor(at, "updatedAt"), "updatedAt"), at);
  assert.equal(readCursor(writeCursor(at), "name"), null); // another order's next
  assert.equal(readCursor(writeCursor(at, "-name"), "name"), null); // the other direction
  // A field's value can be anything a record holds, or nothing; a time can't.
  assert.deepEqual(readCursor(writeCursor({ key: "Ana", id: at.id }, "name"), "name"), { key: "Ana", id: at.id });
  assert.deepEqual(readCursor(writeCursor({ key: null, id: at.id }, "-name"), "-name"), { key: null, id: at.id });
  assert.equal(readCursor(writeCursor({ key: null, id: at.id })), null);
  assert.equal(readCursor(writeCursor({ key: "Ana", id: at.id }, "createdAt"), "createdAt"), null);
  // Anything else is refused, not passed to the database.
  assert.equal(readCursor(writeCursor({ key: at.key, id: "r_x' or 1=1" })), null);
  assert.equal(readCursor("not a cursor"), null);
  assert.equal(readCursor(Buffer.from(JSON.stringify([at.key, at.id])).toString("base64url")), null); // a next from before orders were kept
});
