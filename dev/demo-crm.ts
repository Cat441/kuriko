// The Demo CRM: a stand-in for a SaaS API, so `npm run try` has an API data source that works with no
// account or sign-up. It answers like HubSpot does (each row's values nested under `properties`, a
// cursor to the next page), so it shows what an `api` source in policy.yaml does: plain names for
// nested fields, adding, changing and removing rows, and row rules checked before a change.
//
// docker compose runs it on 127.0.0.1:4100 (service demo-crm). The dev policy (dev/seed.sql) names it
// https://crm.demo.kuriko.test/v1, as a real source would be named; only the local cloud's gateway sends
// that name here (apps/gateway/src/demo-crm.ts). It takes the API key in dev/secrets.*.json, so only the
// gateway can read it, as with any source.
//
// Its data is made up and kept in memory: restarting it (npm run dev:reset, or dev:down then dev:up)
// starts it afresh. No imports beyond Node's own: the container runs this file alone.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export const DEMO_CRM_KEY = "demo-crm-dev-only-key";

/** The people at Kuriko's made-up company who own contacts: the Keycloak realm's sales people. */
export const OWNERS = ["dan@kuriko.test", "maya@kuriko.test", "sam@kuriko.test", "tariq@kuriko.test"];

export interface Row {
  id: string;
  properties: Record<string, string | number | null>;
  createdAt: string;
  updatedAt: string;
}

const FIRST = ["Ana", "Ben", "Chloe", "Dev", "Elena", "Femi", "Grace", "Hiro", "Isla", "Jonas", "Kira", "Luis", "Mei", "Noah", "Olu", "Pia", "Quinn", "Ravi", "Sara", "Tom", "Uma", "Viktor", "Wren", "Yusuf", "Zoe"];
const LAST = ["Abbott", "Brennan", "Castillo", "Duarte", "Eriksen", "Fischer", "Garcia", "Haddad", "Ito", "Jensen", "Kowalski", "Larsen", "Moreau", "Nakamura", "Okafor", "Patel", "Quinn", "Rossi", "Silva", "Tanaka", "Ueda", "Varga", "Weber", "Yilmaz", "Zhou"];
const TITLES = ["Head of Operations", "VP Sales", "CFO", "IT Manager", "Procurement Lead", "COO", "Engineering Manager", "Office Manager", "Data Analyst", "Founder"];
const STAGES = ["subscriber", "lead", "lead", "opportunity", "opportunity", "customer", "customer", "customer"];
// The same companies as the demo database's deals (dev/postgres), so tools can join the two.
const COMPANIES: [string, string, string][] = [
  ["Northwind", "Retail", "Seattle"], ["Globex", "Manufacturing", "Springfield"], ["Initech", "Software", "Austin"],
  ["Umbrella", "Pharma", "Raccoon City"], ["Hooli", "Software", "Palo Alto"], ["Soylent", "Food", "New York"],
  ["Stark Industries", "Manufacturing", "Los Angeles"], ["Wayne Enterprises", "Conglomerate", "Gotham"], ["Wonka", "Food", "London"],
  ["Cyberdyne", "Robotics", "Sunnyvale"], ["Tyrell", "Biotech", "Los Angeles"], ["Acme", "Manufacturing", "Phoenix"],
  ["Vandelay", "Import/Export", "New York"], ["Pied Piper", "Software", "Palo Alto"], ["Massive Dynamic", "Research", "Boston"],
  ["Aperture", "Research", "Cleveland"], ["Oscorp", "Biotech", "New York"], ["Gringotts", "Finance", "London"],
  ["Monsters Inc", "Energy", "Monstropolis"], ["Dunder Mifflin", "Paper", "Scranton"], ["Prestige Worldwide", "Events", "San Diego"],
  ["Bluth Company", "Real Estate", "Newport Beach"], ["Sterling Cooper", "Advertising", "New York"], ["Duff", "Food", "Springfield"],
  ["Nakatomi", "Finance", "Los Angeles"], ["Virtucon", "Conglomerate", "Geneva"], ["Spacely Sprockets", "Manufacturing", "Orbit City"],
  ["Cogswell Cogs", "Manufacturing", "Orbit City"], ["Ollivanders", "Retail", "London"], ["Krusty Krab", "Food", "Bikini Bottom"],
  ["Gekko & Co", "Finance", "New York"], ["Rekall", "Software", "Denver"], ["Weyland", "Aerospace", "Houston"],
  ["Black Mesa", "Research", "Albuquerque"], ["Planet Express", "Logistics", "New York"], ["Contoso", "Software", "Redmond"],
  ["Fabrikam", "Manufacturing", "Chicago"], ["Tailspin", "Aerospace", "Seattle"], ["Litware", "Software", "Dublin"],
  ["Proseware", "Software", "Toronto"],
];

/** Small and seeded, so every start makes the same data. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const day = (offset: number, from = Date.now()) => new Date(from + offset * 86_400_000).toISOString().slice(0, 10);

/** The CRM's made-up companies and contacts, the same every time for the same `now` day. */
export function seedData(now = Date.now()) {
  const r = random(42);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const companies = new Map<string, Row>();
  COMPANIES.forEach(([name, industry, city], i) => {
    const id = String(501 + i);
    const created = `${day(-400 + i * 5, now)}T09:00:00.000Z`;
    companies.set(id, {
      id,
      properties: { name, domain: `${slug(name)}.test`, industry, city, employees: 20 + Math.floor(r() ** 2 * 5000) },
      createdAt: created,
      updatedAt: created,
    });
  });
  const contacts = new Map<string, Row>();
  const emails = new Set<string>();
  for (let i = 0; i < 240; i++) {
    const id = String(1001 + i);
    const [company] = COMPANIES[i % COMPANIES.length]!;
    const first = pick(FIRST);
    const last = pick(LAST);
    let email = `${slug(first)}.${slug(last)}@${slug(company)}.test`;
    for (let n = 2; emails.has(email); n++) email = `${slug(first)}.${slug(last)}${n}@${slug(company)}.test`;
    emails.add(email);
    const created = `${day(-360 + Math.floor(r() * 330), now)}T10:00:00.000Z`;
    contacts.set(id, {
      id,
      properties: {
        firstname: first,
        lastname: last,
        email,
        phone: `+1 555 01${String(i).padStart(2, "0").slice(-2)} ${String(1000 + Math.floor(r() * 9000))}`,
        jobtitle: pick(TITLES),
        company,
        lifecycle_stage: pick(STAGES),
        owner: OWNERS[Math.floor(r() * 3.4)]!, // mostly dan, maya and sam; a few are tariq's
        last_contacted: day(-Math.floor(r() * 120), now),
      },
      createdAt: created,
      updatedAt: created,
    });
  }
  return { companies, contacts };
}

/** The CRM's routes, under /v1. Exported for the tests; `main` below serves it. */
export function createDemoCrm(opts: { key?: string; now?: number; log?: (line: string) => void } = {}) {
  const key = opts.key ?? DEMO_CRM_KEY;
  const data = seedData(opts.now);
  const tables: Record<string, Map<string, Row>> = { contacts: data.contacts, companies: data.companies };
  let nextId = 2001;

  const send = (res: ServerResponse, status: number, body?: unknown) => {
    res.writeHead(status, body === undefined ? {} : { "content-type": "application/json" });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const readBody = async (req: IncomingMessage): Promise<unknown> => {
    let text = "";
    for await (const chunk of req) {
      text += chunk;
      if (text.length > 100_000) throw new Error("too large");
    }
    return text ? JSON.parse(text) : undefined;
  };
  /** The `properties` of a body, as text and numbers only. */
  const propertiesOf = (body: unknown): Record<string, string | number | null> | null => {
    const p = (body as { properties?: unknown } | undefined)?.properties;
    if (!p || typeof p !== "object" || Array.isArray(p)) return null;
    const out: Record<string, string | number | null> = {};
    for (const [k, v] of Object.entries(p)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      if (v === null || typeof v === "string" || typeof v === "number") out[k] = v;
      else if (typeof v === "boolean") out[k] = String(v);
    }
    return out;
  };

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://demo-crm");
    if (url.pathname === "/healthz") return send(res, 200, { ok: true });
    if (req.headers.authorization !== `Bearer ${key}`) return send(res, 401, { message: "A valid API key is required (Authorization: Bearer ...)." });

    const [, version, name = "", id, extra] = url.pathname.split("/");
    const table = Object.hasOwn(tables, name) ? tables[name] : undefined;
    if (version !== "v1" || !table || extra !== undefined) return send(res, 404, { message: `No such endpoint: ${url.pathname}` });

    if (!id) {
      if (req.method === "GET") {
        // Pages of `limit` (at most 100), in id order; paging.next.after is where the next one starts.
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 100));
        const after = url.searchParams.get("after");
        const all = [...table.values()].sort((a, b) => Number(a.id) - Number(b.id));
        const start = after ? all.findIndex((row) => Number(row.id) > Number(after)) : 0;
        const results = start < 0 ? [] : all.slice(start, start + limit);
        const more = start >= 0 && start + limit < all.length;
        return send(res, 200, { results, ...(more ? { paging: { next: { after: results.at(-1)!.id } } } : {}) });
      }
      if (req.method === "POST" && name === "contacts") {
        const properties = propertiesOf(await readBody(req));
        if (!properties) return send(res, 400, { message: "Send { properties: { ... } }." });
        if (!properties.email) return send(res, 400, { message: "A contact needs an email." });
        const now = new Date().toISOString();
        const row: Row = { id: String(nextId++), properties, createdAt: now, updatedAt: now };
        table.set(row.id, row);
        return send(res, 201, row);
      }
      return send(res, 405, { message: `${req.method} isn't allowed on /v1/${name}.` });
    }

    const row = table.get(id);
    if (!row) return send(res, 404, { message: `No ${name.replace(/s$/, "")} ${id}.` });
    if (req.method === "GET") return send(res, 200, row);
    if (name !== "contacts") return send(res, 405, { message: `${name} can't be changed here.` });
    if (req.method === "PATCH") {
      const properties = propertiesOf(await readBody(req));
      if (!properties) return send(res, 400, { message: "Send { properties: { ... } }." });
      row.properties = { ...row.properties, ...properties };
      row.updatedAt = new Date().toISOString();
      return send(res, 200, row);
    }
    if (req.method === "DELETE") {
      table.delete(id);
      return send(res, 204);
    }
    return send(res, 405, { message: `${req.method} isn't allowed on /v1/${name}/{id}.` });
  }

  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      await handle(req, res);
    } catch (e) {
      send(res, 400, { message: (e as Error).message });
    }
    if (req.url !== "/healthz") opts.log?.(`${req.method} ${req.url} ${res.statusCode}`);
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 4100);
  createServer(createDemoCrm({ key: process.env.DEMO_CRM_KEY || DEMO_CRM_KEY, log: (l) => console.log(`[demo-crm] ${l}`) })).listen(port, () =>
    console.log(`[demo-crm] Demo CRM on :${port}`),
  );
}
