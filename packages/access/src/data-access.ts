// What someone can reach, by data source, as the home page shows it. Worked out with the same
// functions the gateway decides with (authorize), so the page never promises more than a request
// would get: write if any group grants write, every row if any granting group has no row rule, and
// a field hidden only where every granting group hides it (as applyMasking does row by row).
import { authorize } from "./policy.ts";
import { describeRule } from "./rows.ts";
import type { Access, Principal } from "./types.ts";

export interface ResourceAccess {
  /** A table, dataset or API resource; "*" for every one the source has. */
  resource: string;
  access: Access;
  /** Null: every row. Otherwise the rows you get, in words (any one of these). */
  rows: string[] | null;
  /** Hidden on every row you get. */
  hidden: string[];
  /** Hidden on only some of your rows: shown only through a group that limits rows. */
  partlyHidden: string[];
}

export interface SourceAccess {
  connector: string;
  /** The highest level across its resources. */
  access: Access;
  resources: ResourceAccess[];
  /** The access groups this comes through. */
  via: string[];
}

const uniq = <T>(xs: T[]) => [...new Set(xs)];

function resourceAccess(p: Principal, connector: string, resource: string): ResourceAccess | null {
  const read = authorize(p, { connector, resource, access: "read" });
  if (!read.allowed) return null;
  // "*" entries describe only the groups that grant everything; named ones include those too, as the gateway does.
  const grants = (resource === "*" ? read.grants.filter((g) => g.grant.resources.includes("*")) : read.grants).map((g) => g.grant);
  const masks = grants.map((g) => ({ fields: new Set(g.mask ?? []), everyRow: !g.rows }));
  const anyMasked = uniq(masks.flatMap((m) => [...m.fields])).sort();
  const hidden = anyMasked.filter((f) => masks.every((m) => m.fields.has(f)));
  // A group that grants every row and shows the field shows it on every row: not hidden at all.
  const partlyHidden = anyMasked.filter((f) => !hidden.includes(f) && !masks.some((m) => m.everyRow && !m.fields.has(f)));
  return {
    resource,
    access: authorize(p, { connector, resource, access: "write" }).allowed ? "write" : "read",
    rows: grants.some((g) => !g.rows) ? null : uniq(grants.map((g) => describeRule(g.rows!))),
    hidden,
    partlyHidden,
  };
}

/** Every data source this person's groups reach, with what they get from each resource. */
export function dataAccess(p: Principal): SourceAccess[] {
  const byConnector = new Map<string, { resources: Set<string>; via: Set<string> }>();
  for (const g of p.groups)
    for (const gr of g.grants) {
      const e = byConnector.get(gr.connector) ?? { resources: new Set(), via: new Set() };
      gr.resources.forEach((r) => e.resources.add(r));
      e.via.add(g.name);
      byConnector.set(gr.connector, e);
    }
  return [...byConnector.entries()]
    .map(([connector, e]) => {
      // Every resource first, then the named ones in order.
      const names = [...e.resources].sort((a, b) => (a === "*" ? -1 : b === "*" ? 1 : a.localeCompare(b)));
      const resources = names.map((r) => resourceAccess(p, connector, r)).filter((r): r is ResourceAccess => r !== null);
      return { connector, access: resources.some((r) => r.access === "write") ? "write" : "read", resources, via: [...e.via].sort() } satisfies SourceAccess;
    })
    .filter((s) => s.resources.length)
    .sort((a, b) => a.connector.localeCompare(b.connector));
}
