// Row rules: a grant can be limited to some rows of what it grants, e.g. sales reps see only their own
// deals, or finance sees only closed ones. In policy.yaml, on a grant:
//
//   rows:
//     rep_email: $me          # the field equals the email of whoever is using the tool
//     stage: [won, lost]      # the field is any of these
//
// Every field must match (and). Values are compared as text, so 5 matches "5". $me matches the
// viewer's email whatever its case. A list field (e.g. an array of tags) matches if any of its
// items does. Pure: connectors turn rules into their own queries, and the gateway checks every row.
import type { Row } from "./types.ts";

/** Stands for the viewer's email in a row rule. */
export const ME = "$me";

export type RowValue = string | number | boolean;
/** As policy.yaml writes it: field -> value, or any of several values. */
export type RowRule = Record<string, RowValue | RowValue[]>;

/** A rule for one person: $me replaced by their email. `fold` compares without case (emails). */
export type RowCondition = Record<string, { any: string[]; fold: boolean }>;

/** A rule as it applies to `email`. */
export function resolveRule(rule: RowRule, email: string): RowCondition {
  const out: RowCondition = {};
  for (const [field, v] of Object.entries(rule)) {
    const values = Array.isArray(v) ? v : [v];
    const fold = values.some((x) => x === ME);
    out[field] = { any: values.map((x) => (x === ME ? email.toLowerCase() : String(x))), fold };
  }
  return out;
}

const text = (v: unknown) => (v === null || v === undefined ? null : typeof v === "object" ? JSON.stringify(v) : String(v));

/** Whether a row meets a condition: every field, each matching one of its values. */
export function rowMatches(row: Row, cond: RowCondition): boolean {
  return Object.entries(cond).every(([field, { any, fold }]) => {
    // A field by its own name, else as a dotted path into nested values (an API's user.login).
    const raw = field in row ? row[field] : field.split(".").reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), row);
    const items = Array.isArray(raw) ? raw : [raw];
    return items.some((item) => {
      const t = text(item);
      if (t === null) return false;
      return fold ? any.includes(t.trim().toLowerCase()) : any.includes(t);
    });
  });
}

/** A rule in a plan or a reply: "rep_email is you, stage is won or lost". */
export function describeRule(rule: RowRule): string {
  return Object.entries(rule)
    .map(([field, v]) => {
      const vs = (Array.isArray(v) ? v : [v]).map((x) => (x === ME ? "you" : String(x)));
      return `${field} is ${vs.length > 1 ? `${vs.slice(0, -1).join(", ")} or ${vs.at(-1)}` : vs[0]}`;
    })
    .join(", ");
}

/** Checks a rule from policy.yaml. Problems are returned in words an admin can act on. */
export function checkRule(raw: unknown, at: string, fieldOk: (f: string) => boolean = (f) => f.length > 0 && f.length <= 100): { rule: RowRule | null; problems: string[] } {
  const problems: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { rule: null, problems: [`${at}: rows should map a field to a value, e.g. rows: { rep_email: $me }.`] };
  const entries = Object.entries(raw as Record<string, unknown>);
  if (!entries.length) problems.push(`${at}: rows is empty. Leave it out to grant every row.`);
  const rule: RowRule = {};
  const ok = (x: unknown): x is RowValue => typeof x === "string" || typeof x === "number" || typeof x === "boolean";
  for (const [field, v] of entries) {
    if (!fieldOk(field)) problems.push(`${at}: "${field}" isn't a field name rows can use.`);
    if (Array.isArray(v)) {
      if (!v.length || !v.every(ok)) problems.push(`${at}.${field}: give one value, or a list of values, e.g. [won, lost].`);
      else rule[field] = [...new Set(v.map((x) => (typeof x === "string" ? x.trim() : x)))].sort((a, b) => String(a).localeCompare(String(b)));
    } else if (ok(v)) rule[field] = typeof v === "string" ? v.trim() : v;
    else problems.push(`${at}.${field}: give a value (text, a number, true/false or $me), or a list of them.`);
  }
  return { rule: problems.length ? null : rule, problems };
}
