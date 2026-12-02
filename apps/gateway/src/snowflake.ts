// Snowflake as a Kuriko data source, through its SQL API with key-pair sign-in: the private key is in
// Secret Manager (the connector names it), and the rest (account, user, warehouse, database, schema,
// role) is in policy.yaml. Identifiers are checked names written unquoted, so Snowflake resolves them
// as it would in any worksheet; every value is a bind variable.
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import type { Row, RowCondition } from "@kuriko/access";
import { MAX_ROWS } from "./max-rows.ts";

const WAIT_MS = 30_000;
/** The longest one request may take: past the wait Snowflake is asked for, so a slow query isn't cut off. */
const REQUEST_TIMEOUT_MS = WAIT_MS + 15_000;
const TOKEN_TTL_S = 3_540; // Snowflake accepts key-pair tokens for up to an hour
/** An account identifier: orgname-accountname, or an account locator (xy12345, xy12345.eu-west-1). */
export const ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,254}$/;
/** An unquoted Snowflake identifier. */
export const IDENT = /^[A-Za-z_][A-Za-z0-9_$]{0,254}$/;

export interface SnowflakeConfig {
  account: string;
  user: string;
  warehouse: string;
  database: string;
  schema: string;
  role?: string;
}

export class SnowflakeError extends Error {
  override name = "SnowflakeError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface RowType {
  name: string;
  type: string;
  scale?: number | null;
}
interface Result {
  statementHandle?: string;
  message?: string;
  code?: string;
  /** partitionInfo: a big result comes in parts; the first is in this response, the rest are fetched by number. */
  resultSetMetaData?: { rowType?: RowType[]; partitionInfo?: { rowCount?: number }[] };
  data?: (string | null)[][];
}

/** The account as Snowflake's hostname wants it (lowercase, underscores as dashes). */
const host = (account: string) => `https://${account.toLowerCase().replace(/_/g, "-")}.snowflakecomputing.com`;

/** A signed key-pair token for `user` (Snowflake's documented JWT form). */
export function keyPairToken(cfg: Pick<SnowflakeConfig, "account" | "user">, key: KeyObject, now = Math.floor(Date.now() / 1000)): string {
  const account = cfg.account.split(".")[0]!.toUpperCase(); // a locator's region isn't part of it
  const who = `${account}.${cfg.user.toUpperCase()}`;
  const der = createPublicKey(key).export({ type: "spki", format: "der" });
  const fingerprint = `SHA256:${createHash("sha256").update(der).digest("base64")}`;
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: `${who}.${fingerprint}`, sub: who, iat: now, exp: now + TOKEN_TTL_S })}`;
  return `${body}.${sign("RSA-SHA256", Buffer.from(body), key).toString("base64url")}`;
}

/** Reads the private key from its secret. Only unencrypted PKCS#8 (or PKCS#1) PEM keys. */
export function privateKey(pem: string): KeyObject {
  try {
    return createPrivateKey({ key: pem.trim(), format: "pem" });
  } catch {
    throw new SnowflakeError(
      400,
      "The Snowflake key in Secret Manager isn't an unencrypted private key (PEM). Store the key itself, without a passphrase (openssl pkcs8 -topk8 -nocrypt).",
    );
  }
}

export function createSnowflake(cfg: SnowflakeConfig, key: KeyObject, fetcher: typeof fetch = fetch, timeoutMs = REQUEST_TIMEOUT_MS) {
  for (const [k, v] of Object.entries({ warehouse: cfg.warehouse, database: cfg.database, schema: cfg.schema, ...(cfg.role ? { role: cfg.role } : {}) }))
    if (!IDENT.test(v)) throw new SnowflakeError(400, `The Snowflake ${k} "${v}" isn't a name Kuriko can use.`);
  if (!ACCOUNT.test(cfg.account)) throw new SnowflakeError(400, `"${cfg.account}" isn't a Snowflake account identifier.`);
  let token: { value: string; until: number } | null = null;
  const auth = () => {
    const now = Math.floor(Date.now() / 1000);
    if (!token || token.until < now + 60) token = { value: keyPairToken(cfg, key, now), until: now + TOKEN_TTL_S };
    return token.value;
  };

  async function call(path: string, body?: unknown): Promise<{ status: number; out: Result }> {
    const signal = AbortSignal.timeout(timeoutMs);
    const late = (e: unknown) => (signal.aborted ? new SnowflakeError(504, "Snowflake took too long to answer.") : e);
    const res = await fetcher(`${host(cfg.account)}${path}`, {
      signal,
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${auth()}`,
        "x-snowflake-authorization-token-type": "KEYPAIR_JWT",
        accept: "application/json",
        "user-agent": "kuriko",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).catch((e) => {
      throw late(e);
    });
    const out = (await res.json().catch((e) => {
      if (signal.aborted) throw late(e);
      return {};
    })) as Result;
    return { status: res.status, out };
  }

  function fail(status: number, out: Result, what: string): never {
    const m = out.message ?? String(status);
    if (status === 401 || status === 403)
      throw new SnowflakeError(403, `Snowflake didn't accept Kuriko's key for ${cfg.user}. Check the user's RSA_PUBLIC_KEY matches the key in Secret Manager. (${m})`);
    if (/does not exist or not authorized/i.test(m)) throw new SnowflakeError(404, `Snowflake has no ${what}, or ${cfg.user} can't read it (${m}).`);
    if (/invalid identifier/i.test(m)) throw new SnowflakeError(400, `${what} has no column a row rule in policy.yaml uses (${m}). Fix the rule, or give it its own grant.`);
    throw new SnowflakeError(status >= 500 ? 502 : 400, `Snowflake: ${m}`);
  }

  return {
    /** The rows the person may see (up to `limit`). `where`: as in connectors.read. */
    async list(table: string, where: RowCondition[] | null = null, limit = MAX_ROWS): Promise<Row[]> {
      if (!IDENT.test(table)) throw new SnowflakeError(400, `"${table}" isn't a Snowflake table name.`);
      const binds: string[] = [];
      const field = (f: string, { any, fold }: RowCondition[string]) => {
        if (!IDENT.test(f)) throw new SnowflakeError(400, `"${f}" isn't a Snowflake column name.`);
        const marks = any.map((v) => (binds.push(v), "?")).join(", ");
        return fold ? `LOWER(TO_VARCHAR(${f})) IN (${marks})` : `TO_VARCHAR(${f}) IN (${marks})`;
      };
      const filter = where?.map((cond) => `(${Object.entries(cond).map(([f, v]) => field(f, v)).join(" AND ")})`).join(" OR ");
      const what = `table ${cfg.database}.${cfg.schema}.${table}`;
      let { status, out } = await call("/api/v2/statements", {
        statement: `SELECT * FROM ${cfg.database}.${cfg.schema}.${table}${filter ? ` WHERE ${filter}` : ""} LIMIT ${limit}`,
        timeout: WAIT_MS / 1000,
        warehouse: cfg.warehouse,
        database: cfg.database,
        schema: cfg.schema,
        ...(cfg.role ? { role: cfg.role } : {}),
        bindings: Object.fromEntries(binds.map((value, i) => [String(i + 1), { type: "TEXT", value }])),
      });
      // 202: still running; ask again until it's done.
      const started = Date.now();
      while (status === 202 && out.statementHandle) {
        if (Date.now() - started > WAIT_MS) throw new SnowflakeError(504, `Snowflake took too long to read ${what}.`);
        await new Promise((r) => setTimeout(r, 500));
        ({ status, out } = await call(`/api/v2/statements/${encodeURIComponent(out.statementHandle)}`));
      }
      if (status !== 200) fail(status, out, what);
      const cols = out.resultSetMetaData?.rowType ?? [];
      const parts = out.resultSetMetaData?.partitionInfo?.length ?? 1;
      const handle = out.statementHandle;
      const rows = (out.data ?? []).map((cells) => toRow(cols, cells));
      for (let i = 1; i < parts && handle && rows.length < limit; i++) {
        const part = await call(`/api/v2/statements/${encodeURIComponent(handle)}?partition=${i}`);
        if (part.status !== 200) fail(part.status, part.out, what);
        rows.push(...(part.out.data ?? []).map((cells) => toRow(cols, cells)));
      }
      return rows.slice(0, limit);
    },
  };
}

/**
 * Snowflake values arrive as text. Unquoted column names come back in capitals (EMAIL); they're
 * lowercased so masks and row rules in policy.yaml use the same names as in SQL (email).
 */
export function toRow(cols: RowType[], cells: (string | null)[]): Row {
  const row: Row = {};
  cols.forEach((c, i) => (row[/[a-z]/.test(c.name) ? c.name : c.name.toLowerCase()] = value(c, cells[i] ?? null)));
  return row;
}

function value(c: RowType, v: string | null): unknown {
  if (v === null) return null;
  switch (c.type.toLowerCase()) {
    case "fixed": {
      if (c.scale) return v; // exact decimals stay exact
      const n = Number(v);
      return Number.isSafeInteger(n) ? n : v;
    }
    case "real":
      return Number(v);
    case "boolean":
      return v === "true" || v === "1";
    case "date":
      return new Date(Number(v) * 86_400_000).toISOString().slice(0, 10); // days since the epoch
    case "timestamp_ntz":
    case "timestamp_ltz":
    case "timestamp_tz":
      return new Date(Math.round(Number(v.split(" ")[0]) * 1000)).toISOString(); // seconds since the epoch[, offset]
    case "variant":
    case "object":
    case "array":
      try {
        return JSON.parse(v);
      } catch {
        return v;
      }
    default:
      return v; // text, time, binary (hex), geography: as Snowflake writes them
  }
}
