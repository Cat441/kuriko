// BigQuery as a Kuriko data source, read with the gateway's own Google identity: no credential exists
// to leak or rotate. Whoever manages each dataset grants that identity read access, in their own
// Terraform (kuriko policy plan prints what to add). With no row rule, rows come from tabledata.list, which costs nothing to call (a
// query bills for scanning the table, LIMIT or not). A row rule has to filter in BigQuery so the row
// limit counts only rows the person may see, so those reads are a query, billed to the install's project.
// Both follow BigQuery's pages (pageToken) until they have `limit` rows or the table runs out.
import type { Row, RowCondition } from "@kuriko/access";
import { MAX_ROWS } from "./max-rows.ts";

export type AuthedFetch = (url: string, init?: RequestInit) => Promise<Response>;

const API = "https://bigquery.googleapis.com/bigquery/v2";
const PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const DATASET = /^[A-Za-z0-9_]{1,1024}$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,299}$/;
const SCHEMA_TTL_MS = 5 * 60_000;
const QUERY_WAIT_MS = 30_000;
/** The longest one request may take: past the wait BigQuery is asked for, so a slow query isn't cut off. */
const REQUEST_TIMEOUT_MS = QUERY_WAIT_MS + 15_000;

export class BigQueryError extends Error {
  override name = "BigQueryError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface Field {
  name: string;
  type: string;
  mode?: "NULLABLE" | "REQUIRED" | "REPEATED";
  fields?: Field[];
}
type Cell = { v: unknown };
interface QueryResult {
  jobComplete?: boolean;
  jobReference?: { projectId: string; jobId: string; location?: string };
  schema?: { fields?: Field[] };
  rows?: { f: Cell[] }[];
  pageToken?: string;
}

/** `jobProject`: where queries run and are billed (the install's own project). */
export function createBigQuery(fetcher: AuthedFetch, jobProject: string, timeoutMs = REQUEST_TIMEOUT_MS) {
  const schemas = new Map<string, { at: number; type: string; fields: Field[] }>();

  async function call<T>(path: string, what: string, body?: unknown): Promise<T> {
    const signal = AbortSignal.timeout(timeoutMs);
    let res: Response;
    let out: { error?: { message?: string } };
    try {
      res = await fetcher(`${API}${path}`, body === undefined ? { signal } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
      out = (await res.json().catch((e) => {
        if (signal.aborted) throw e;
        return {};
      })) as typeof out;
    } catch (e) {
      if (signal.aborted) throw new BigQueryError(504, `BigQuery took too long to answer for ${what}.`);
      throw e;
    }
    if (res.ok) return out as T;
    const detail = out.error?.message ?? String(res.status);
    if (res.status === 403)
      throw new BigQueryError(403, `Kuriko has no access to ${what} yet. Whoever manages that dataset grants Kuriko's gateway read access (kuriko policy plan shows the Terraform to add). (${detail})`);
    if (res.status === 404) throw new BigQueryError(404, `BigQuery has no ${what}.`);
    if (res.status === 400 && /Unrecognized name/i.test(detail))
      throw new BigQueryError(400, `${what} has no column a row rule in policy.yaml uses (${detail}). Fix the rule, or give it its own grant.`);
    throw new BigQueryError(res.status, `BigQuery: ${detail}`);
  }

  async function table(project: string, dataset: string, name: string) {
    const key = `${project}.${dataset}.${name}`;
    const hit = schemas.get(key);
    if (hit && Date.now() - hit.at < SCHEMA_TTL_MS) return hit;
    const t = await call<{ type: string; schema?: { fields?: Field[] } }>(`/projects/${project}/datasets/${dataset}/tables/${name}`, `table ${key}`);
    const out = { at: Date.now(), type: t.type, fields: t.schema?.fields ?? [] };
    schemas.set(key, out);
    return out;
  }

  /** Rows meeting any condition, filtered by BigQuery. Fields and table are checked names; values are parameters. */
  async function query(project: string, dataset: string, name: string, where: RowCondition[] | null, limit: number): Promise<Row[]> {
    const params: { name: string; values: string[] }[] = [];
    const field = (f: string, { any, fold }: RowCondition[string]) => {
      if (!NAME.test(f)) throw new BigQueryError(400, `"${f}" isn't a BigQuery column name.`);
      const p = `p${params.length}`;
      params.push({ name: p, values: any });
      return fold ? `LOWER(CAST(\`${f}\` AS STRING)) IN UNNEST(@${p})` : `CAST(\`${f}\` AS STRING) IN UNNEST(@${p})`;
    };
    const filter = where?.map((cond) => `(${Object.entries(cond).map(([f, v]) => field(f, v)).join(" AND ")})`).join(" OR ");
    const what = `table ${dataset}.${name}`;
    let r = await call<QueryResult>(`/projects/${jobProject}/queries`, what, {
      query: `SELECT * FROM \`${project}.${dataset}.${name}\`${filter ? ` WHERE ${filter}` : ""} LIMIT ${limit}`,
      useLegacySql: false,
      parameterMode: "NAMED",
      queryParameters: params.map((p) => ({
        name: p.name,
        parameterType: { type: "ARRAY", arrayType: { type: "STRING" } },
        parameterValue: { arrayValues: p.values.map((value) => ({ value })) },
      })),
      maxResults: limit,
      timeoutMs: QUERY_WAIT_MS,
      formatOptions: { useInt64Timestamp: true },
    });
    const job = r.jobReference;
    const results = (page?: string) =>
      call<QueryResult>(
        `/projects/${job!.projectId}/queries/${job!.jobId}?maxResults=${limit}&timeoutMs=10000&formatOptions.useInt64Timestamp=true` +
          `${job!.location ? `&location=${encodeURIComponent(job!.location)}` : ""}${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`,
        what,
      );
    const started = Date.now();
    while (!r.jobComplete) {
      if (Date.now() - started > QUERY_WAIT_MS || !job) throw new BigQueryError(504, `BigQuery took too long to read ${dataset}.${name}.`);
      r = await results();
    }
    const fields = r.schema?.fields ?? [];
    const out = (r.rows ?? []).map((row) => toRow(fields, row.f));
    // A big result comes in pages (BigQuery sends up to about 10 MB at a time).
    while (r.pageToken && out.length < limit && job) {
      r = await results(r.pageToken);
      out.push(...(r.rows ?? []).map((row) => toRow(fields, row.f)));
    }
    return out.slice(0, limit);
  }

  return {
    /** The rows the person may see (up to `limit`), as plain values. `where`: as in connectors.read. */
    async list(project: string, dataset: string, name: string, where: RowCondition[] | null = null, limit = MAX_ROWS): Promise<Row[]> {
      // Checked here too: these go into a URL path and a query.
      if (!PROJECT.test(project) || !DATASET.test(dataset) || !NAME.test(name)) throw new BigQueryError(400, `"${name}" isn't a BigQuery table name.`);
      const t = await table(project, dataset, name);
      if (t.type !== "TABLE" && t.type !== "EXTERNAL" && t.type !== "VIEW" && t.type !== "MATERIALIZED_VIEW")
        throw new BigQueryError(400, `${dataset}.${name} is a ${t.type.toLowerCase().replace("_", " ")}; Kuriko reads tables and views.`);
      // Views have no stored rows to list, so they're always a query.
      if (where || t.type === "VIEW" || t.type === "MATERIALIZED_VIEW") return query(project, dataset, name, where, limit);
      const out: Row[] = [];
      let page: string | undefined;
      do {
        const data = await call<{ rows?: { f: Cell[] }[]; pageToken?: string }>(
          `/projects/${project}/datasets/${dataset}/tables/${name}/data?maxResults=${limit - out.length}&formatOptions.useInt64Timestamp=true` +
            (page ? `&pageToken=${encodeURIComponent(page)}` : ""),
          `table ${dataset}.${name}`,
        );
        out.push(...(data.rows ?? []).map((r) => toRow(t.fields, r.f)));
        page = data.pageToken;
      } while (page && out.length < limit);
      return out.slice(0, limit);
    },
  };
}

export function toRow(fields: Field[], cells: Cell[]): Row {
  const row: Row = {};
  fields.forEach((f, i) => (row[f.name] = value(f, cells[i]?.v)));
  return row;
}

function value(f: Field, v: unknown): unknown {
  if (v === null || v === undefined) return f.mode === "REPEATED" ? [] : null;
  if (f.mode === "REPEATED") return (v as Cell[]).map((c) => value({ ...f, mode: "NULLABLE" }, c.v));
  switch (f.type) {
    case "INTEGER":
    case "INT64": {
      const n = Number(v);
      return Number.isSafeInteger(n) ? n : String(v);
    }
    case "FLOAT":
    case "FLOAT64":
      return Number(v);
    case "NUMERIC":
    case "BIGNUMERIC":
      return String(v); // exact decimals stay exact
    case "BOOLEAN":
    case "BOOL":
      return v === "true" || v === true;
    case "TIMESTAMP":
      return new Date(Number(BigInt(v as string) / 1000n)).toISOString(); // microseconds since the epoch
    case "RECORD":
    case "STRUCT":
      return toRow(f.fields ?? [], (v as { f: Cell[] }).f);
    case "JSON":
      try {
        return JSON.parse(v as string);
      } catch {
        return v;
      }
    default:
      return v; // STRING, BYTES (base64), DATE, TIME, DATETIME, GEOGRAPHY: as BigQuery writes them
  }
}
