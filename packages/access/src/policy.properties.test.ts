// Property tests: the masking and policy rules hold for any input fast-check can think of, not just
// the examples in policy.test.ts and policy-file.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { applyMasking, resolvePrincipal } from "./policy.ts";
import { PolicyFileError, parsePolicy } from "./policy-file.ts";
import type { AccessGroup } from "./types.ts";

const groups: AccessGroup[] = [
  { id: "sales", name: "data:sales", idpGroups: ["sales-team"], grants: [{ connector: "warehouse", resources: ["sales"], access: "read", mask: ["email", "contact.phone"] }] },
];
const sales = resolvePrincipal({ email: "a@co", name: "A", idpGroups: ["sales-team"] }, { groups, roleRules: [] });

// Field names as a source might spell them: masks match whatever case the source uses.
const cased = (name: string) => fc.constantFrom(name, name.toUpperCase(), name[0]!.toUpperCase() + name.slice(1));
const SECRET = "kuriko-secret-";

test("a masked field's value never reaches the reader, whatever its case, nesting or neighbours", () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.record({ email: cased("email"), contact: cased("contact"), phone: cased("phone"), n: fc.nat(), extra: fc.dictionary(fc.string({ maxLength: 8 }), fc.jsonValue({ maxDepth: 2 }), { maxKeys: 4 }) }),
        { minLength: 1, maxLength: 8 },
      ),
      (specs) => {
        const rows = specs.map((s, i) => ({ ...s.extra, [s.email]: `${SECRET}${i}-e`, [s.contact]: { [s.phone]: `${SECRET}${i}-p`, kept: i } }));
        const r = applyMasking(sales, "warehouse", "sales", rows);
        assert.ok(r.ok, JSON.stringify(r));
        assert.equal(r.rows.length, rows.length, "masking never drops or adds rows");
        assert.ok(!JSON.stringify(r.rows).includes(SECRET), JSON.stringify(r.rows));
      },
    ),
    { numRuns: 300 },
  );
});

test("masking never throws, whatever a source sends", () => {
  fc.assert(
    fc.property(fc.array(fc.anything({ maxDepth: 3 }), { maxLength: 6 }), (rows) => {
      const r = applyMasking(sales, "warehouse", "sales", rows as never);
      assert.equal(typeof r.ok, "boolean");
    }),
    { numRuns: 300 },
  );
});

test("someone without a grant gets nothing, whatever the rows", () => {
  const nobody = resolvePrincipal({ email: "b@co", name: "B", idpGroups: ["support"] }, { groups, roleRules: [] });
  fc.assert(
    fc.property(fc.array(fc.dictionary(fc.string(), fc.jsonValue({ maxDepth: 2 })), { maxLength: 5 }), (rows) => {
      const r = applyMasking(nobody, "warehouse", "sales", rows);
      assert.equal(r.ok, false);
      assert.equal("rows" in r, false);
    }),
    { numRuns: 200 },
  );
});

test("a policy file is either valid or refused with reasons: parsing never fails any other way", () => {
  fc.assert(
    fc.property(fc.oneof(fc.anything({ maxDepth: 4 }), fc.record({ roles: fc.anything(), connectors: fc.anything(), access: fc.anything(), clients: fc.anything(), reviews: fc.anything(), analytics: fc.anything(), usage_report: fc.anything() }, { requiredKeys: [] })), (raw) => {
      try {
        parsePolicy(raw, (name) => `projects/p/secrets/${name}`);
      } catch (e) {
        assert.ok(e instanceof PolicyFileError, String(e));
      }
    }),
    { numRuns: 500 },
  );
});
