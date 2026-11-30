import type postgres from "postgres";
import { apiConfig, bindParams, type Row, type RowCondition } from "@kuriko/access";
import type { Secrets } from "@kuriko/adapter-core";
import { open, type Connector } from "@kuriko/db";
import { createBigQuery, BigQueryError, type AuthedFetch } from "./bigquery.ts";
import { NotConnectedError, type Connections } from "./connections.ts";
import { ApiError, createJsonApi } from "./json-api.ts";
import { createSnowflake, privateKey, SnowflakeError, type SnowflakeConfig } from "./snowflake.ts";
import { MAX_ROWS } from "./max-rows.ts";

export { MAX_ROWS };

export { ApiError, BigQueryError, NotConnectedError, SnowflakeError };

/** Errors from a source itself (a missing table, Kuriko not given access yet): safe to show the person asking. */
export const isSourceError = (e: unknown): e is { message: string; status?: number } =>
  e instanceof ConnectorError || e instanceof ApiError || e instanceof BigQueryError || e instanceof SnowflakeError;

export interface ConnectorOptions {
  /** fetch as Kuriko's own Google identity (on GCP), for BigQuery, which is read without a credential. */
  googleFetch?: AuthedFetch;
  /** The install's own project: BigQuery datasets named without one, and where queries are billed. */
  project?: string;
  /** For tests: how Snowflake is reached. */
  snowflakeFetch?: typeof fetch;
  /** People's own connections, for per-person (delegated) data sources. */
  connections?: Connections;
  /** For tests: how `api` sources are reached. */
  apiFetch?: typeof fetch;
}

/** Raised for requests a connector can't do; its message is safe to show the person asking. */
export class ConnectorError extends Error {
  override name = "ConnectorError";
}

/** What a read hands back: the rows, and whether there were more than MAX_ROWS (so some were left out). */
export interface ReadResult {
  rows: Row[];
  truncated: boolean;
}

/**
 * Reads connector data. Callers must authorize first: by the time a resource name reaches here it
 * has matched an admin-defined grant, and the credential is fetched from the customer's secret
 * manager by reference. Nothing here ever returns a credential.
 */
export function createConnectorReader(secrets: Secrets, opts: ConnectorOptions = {}) {
  const pools = new Map<string, postgres.Sql>();
  const snowflakes = new Map<string, Promise<ReturnType<typeof createSnowflake>>>();
  const apis = new Map<string, Promise<ReturnType<typeof createJsonApi>>>();
  const bigquery = opts.googleFetch && opts.project ? createBigQuery(opts.googleFetch, opts.project) : null;

  function bq(c: Connector) {
    if (!bigquery || !opts.project) throw new ConnectorError(`${c.id} is BigQuery, which needs Kuriko running on Google Cloud.`);
    if (typeof c.config.dataset !== "string") throw new ConnectorError(`${c.id} has no dataset.`);
    return { project: typeof c.config.project === "string" ? c.config.project : opts.project, dataset: c.config.dataset };
  }

  function snowflake(c: Connector) {
    let s = snowflakes.get(c.id);
    if (!s) {
      if (!c.secretRef) throw new ConnectorError(`Connector "${c.id}" has no credential reference`);
      s = secrets.read({ id: c.secretRef }).then((pem) => createSnowflake(c.config as unknown as SnowflakeConfig, privateKey(pem), opts.snowflakeFetch));
      s.catch(() => snowflakes.delete(c.id)); // a missing or bad key can be fixed; try again next time
      snowflakes.set(c.id, s);
    }
    return s;
  }

  /** The source as this person, with their own connection's token. A token the source refuses means connecting again. */
  async function asPerson<T>(c: Connector, email: string | undefined, fn: (token: string) => Promise<T>): Promise<T> {
    if (!opts.connections) throw new ConnectorError(`${c.id} is per-person, which this gateway isn't set up for.`);
    if (!email) throw new ConnectorError(`${c.id} is per-person: it's read as whoever is using the tool.`);
    const token = await opts.connections.token(c, email);
    try {
      return await fn(token);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        await opts.connections.disconnect(c.id, email);
        throw new NotConnectedError(c, `${c.name} no longer accepts the old connection`);
      }
      throw e;
    }
  }

  /** An `api` source's description of `resource`. */
  function apiResource(c: Connector, resource: string) {
    const r = apiConfig(c.config).resources?.[resource];
    if (!r) throw new ConnectorError(`${c.id} has no "${resource}". Ask an admin to add it to the connector.`);
    return r;
  }

  /** `resource` with the tool's values in its address. */
  function boundResource(c: Connector, resource: string, params: Record<string, string>, use: "list" | "add") {
    const bound = bindParams(apiResource(c, resource), params, use);
    if ("problem" in bound) throw new ConnectorError(`${c.id}'s ${resource} ${bound.problem}`);
    return bound.resource;
  }

  /**
   * `resource` with the row's id and the tool's values in the path `use` goes to. Checked before anyone's
   * token is fetched: nobody should be asked to connect to be told a resource can't do this.
   */
  function byId(c: Connector, resource: string, id: string, params: Record<string, string>, use: "item" | "update" | "remove") {
    if (c.kind !== "api") throw new ConnectorError(`${c.id} (${c.kind}) is read-only in Kuriko for now.`);
    const what = { item: "read one row of", update: "change rows in", remove: "remove rows from" }[use];
    if (!apiResource(c, resource)[use]) throw new ConnectorError(`Kuriko can't ${what} ${c.id}'s ${resource}: its connector in policy.yaml has no ${use} for it.`);
    if (Object.hasOwn(params, "id")) throw new ConnectorError(`${c.id}'s ${resource}: the row's id is passed on its own, not among the values.`);
    const bound = bindParams(apiResource(c, resource), { ...params, id }, use);
    if ("problem" in bound) throw new ConnectorError(`${c.id}'s ${resource} ${bound.problem.replace(/^"id" isn't a value it accepts\.$/, "can't take that id.")}`);
    return bound.resource;
  }

  /** An api source's client, as the person for a per-person source. */
  async function withApi<T>(c: Connector, as: string | undefined, use: (a: ReturnType<typeof createJsonApi>) => Promise<T>): Promise<T> {
    if (c.credentialMode === "delegated") return asPerson(c, as, (t) => use(createJsonApi(c.name, apiConfig(c.config), { token: t }, opts.apiFetch)));
    return use(await api(c));
  }

  function api(c: Connector) {
    let a = apis.get(c.id);
    if (!a) {
      if (!c.secretRef) throw new ConnectorError(`Connector "${c.id}" has no credential reference`);
      a = secrets.read({ id: c.secretRef }).then((secret) => createJsonApi(c.name, apiConfig(c.config), { secret: secret.trim() }, opts.apiFetch));
      a.catch(() => apis.delete(c.id));
      apis.set(c.id, a);
    }
    return a;
  }

  async function pg(c: Connector) {
    let pool = pools.get(c.id);
    if (!pool) {
      if (!c.secretRef) throw new Error(`Connector "${c.id}" has no credential reference`);
      pool = open(await secrets.read({ id: c.secretRef }), { max: 2 });
      pools.set(c.id, pool);
    }
    return pool;
  }

  /**
   * Up to `limit` rows from the source, following its paging. `more`: it stopped early with rows
   * possibly left (an api source scanning for row-rule matches). Callers must authorize first.
   */
  async function fetchRows(c: Connector, resource: string, as: string | undefined, where: RowCondition[] | null, limit: number, params: Record<string, string>): Promise<Row[] | { rows: Row[]; more: boolean }> {
    if (c.kind !== "api" && Object.keys(params).length) throw new ConnectorError(`${c.id} (${c.kind}) doesn't take parameters.`);
    if (where && !where.length) return [];
    if (c.credentialMode === "delegated") {
      if (c.kind === "api") {
        // Before anyone's token is fetched: a bad value shouldn't ask them to connect.
        const r = boundResource(c, resource, params, "list");
        return asPerson(c, as, (t) => createJsonApi(c.name, apiConfig(c.config), { token: t }, opts.apiFetch).list(resource, r, where, limit));
      }
      throw new ConnectorError(`Per-person ${c.kind} isn't supported yet.`);
    }
    switch (c.kind) {
      case "postgres": {
        const sql = await pg(c);
        const schema = typeof c.config.schema === "string" ? c.config.schema : "public";
        // Identifiers are escaped by the driver; values are always parameters, compared as text.
        const field = (name: string, { any, fold }: RowCondition[string]) =>
          fold ? sql`lower(${sql(name)}::text) in ${sql(any)}` : sql`${sql(name)}::text in ${sql(any)}`;
        const all = (cond: RowCondition) => Object.entries(cond).map(([f, v]) => field(f, v)).reduce((a, b) => sql`${a} and ${b}`);
        const filter = where ? where.map((cond) => sql`(${all(cond)})`).reduce((a, b) => sql`${a} or ${b}`) : null;
        try {
          return [...(await (filter
            ? sql`select * from ${sql(schema)}.${sql(resource)} where ${filter} limit ${limit}`
            : sql`select * from ${sql(schema)}.${sql(resource)} limit ${limit}`))];
        } catch (e) {
          if ((e as { code?: string }).code === "42703")
            throw new ConnectorError(`${resource} has no column a row rule in policy.yaml uses (${(e as Error).message}). Fix the rule, or give ${resource} its own grant.`);
          throw e;
        }
      }
      case "bigquery": {
        const b = bq(c);
        return bigquery!.list(b.project, b.dataset, resource, where, limit);
      }
      case "snowflake":
        return (await snowflake(c)).list(resource, where, limit);
      case "api":
        return (await api(c)).list(resource, boundResource(c, resource, params, "list"), where, limit);
      default:
        throw new Error(`Connector kind "${c.kind}" isn't supported yet`);
    }
  }

  return {
    /**
     * Every row the person may see, up to MAX_ROWS, following the source's own paging; `truncated`
     * when there were more. `as`: the person using it, for per-person sources (their own connection
     * is used). `where`: the person's row rules (rowFilter): null reads every row, else rows meeting
     * any condition. They go into the source's own query, so the limit counts only rows the person may see.
     * `params`: the tool's values for an api resource's {placeholders}.
     */
    async read(c: Connector, resource: string, as?: string, where: RowCondition[] | null = null, params: Record<string, string> = {}): Promise<ReadResult> {
      // One row past the limit says whether there were more, without counting the whole table.
      const got = await fetchRows(c, resource, as, where, MAX_ROWS + 1, params);
      const { rows, more } = Array.isArray(got) ? { rows: got, more: false } : got;
      return { rows: rows.slice(0, MAX_ROWS), truncated: more || rows.length > MAX_ROWS };
    },
    /** Adds one row. Callers must authorize write first, as for read. */
    async write(c: Connector, resource: string, values: Record<string, unknown>, as?: string, params: Record<string, string> = {}): Promise<Row> {
      if (c.kind !== "api") throw new ConnectorError(`${c.id} (${c.kind}) is read-only in Kuriko for now.`);
      // Before anyone's token is fetched: nobody should be asked to connect to be told it's read-only.
      if (!apiResource(c, resource).add) throw new ConnectorError(`${c.id}'s ${resource} is read-only in Kuriko: its connector in policy.yaml has no add for it.`);
      const r = boundResource(c, resource, params, "add");
      if (c.credentialMode === "delegated") return asPerson(c, as, (t) => createJsonApi(c.name, apiConfig(c.config), { token: t }, opts.apiFetch).add(resource, r, values));
      return (await api(c)).add(resource, r, values);
    },
    /** One row by its id, as its fields name it: for checking a row rule before a change. Callers must authorize first. */
    async item(c: Connector, resource: string, id: string, as?: string, params: Record<string, string> = {}): Promise<Row> {
      const r = byId(c, resource, id, params, "item");
      return withApi(c, as, (a) => a.item(resource, r));
    },
    /** Changes one row by its id; the changed row, or null if the source sends none back. Callers must check first. */
    async update(c: Connector, resource: string, id: string, values: Record<string, unknown>, as?: string, params: Record<string, string> = {}): Promise<Row | null> {
      const r = byId(c, resource, id, params, "update");
      return withApi(c, as, (a) => a.update(resource, r, values));
    },
    /** Removes one row by its id. Callers must check first. */
    async remove(c: Connector, resource: string, id: string, as?: string, params: Record<string, string> = {}): Promise<void> {
      const r = byId(c, resource, id, params, "remove");
      return withApi(c, as, (a) => a.remove(resource, r));
    },
    /** Checks a connector works before an admin saves it: the credential, and each resource. */
    async check(c: Connector): Promise<Record<string, string[]>> {
      if (c.credentialMode === "delegated") return {};
      if (c.kind === "api") {
        // One page of each resource: the credential works, the path exists, and rows are where the config says.
        const a = await api(c);
        const out: Record<string, string[]> = {};
        for (const name of Object.keys(apiConfig(c.config).resources ?? {}))
          // A resource that takes values has no address to try until a tool gives it some.
          out[name] = apiResource(c, name).params ? [] : Object.keys((await a.list(name, { ...apiResource(c, name), next: undefined }, null, 1)).rows[0] ?? {});
        return out;
      }
      return {};
    },
    /** Forget cached credentials, e.g. after an admin changes a connector. */
    forget(id: string) {
      snowflakes.delete(id);
      apis.delete(id);
      void pools.get(id)?.end({ timeout: 2 });
      pools.delete(id);
    },
    async close() {
      await Promise.all([...pools.values()].map((p) => p.end({ timeout: 2 })));
      pools.clear();
    },
  };
}

export type ConnectorReader = ReturnType<typeof createConnectorReader>;
