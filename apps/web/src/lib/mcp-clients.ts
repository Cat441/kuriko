// Which MCP clients may sign people in: the install's policy.yaml `clients` list, applied into
// mcp_clients by `kuriko policy apply`. Checked on every authorize and token request (not only when
// a client's metadata document is first fetched), so a client removed from the file stops getting
// new tokens straight away and loses access once its current access token expires.
import { allowedClient } from "@kuriko/access";
import type { Pool } from "pg";

const TTL_MS = 15_000;
let cached: { at: number; entries: string[] } | null = null;

/** The allowed entries (known names and URLs), at most a few seconds old. */
export async function allowedClients(pool: Pool): Promise<string[]> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.entries;
  const { rows } = await pool.query<{ client: string }>("select client from mcp_clients");
  cached = { at: Date.now(), entries: rows.map((r) => r.client) };
  return cached.entries;
}

/** Whether a client, by its metadata document URL, may sign people in to this install. */
export async function isClientAllowed(pool: Pool, clientId: string): Promise<boolean> {
  return allowedClient(clientId, await allowedClients(pool)) !== null;
}

/** OAuth endpoints that hand out codes or tokens to a client: where the allowlist is enforced. */
export const CLIENT_PATHS = new Set(["/oauth2/authorize", "/oauth2/token"]);

/** The client_id a request names, from its query (authorize) or form body (token). */
export function requestClientId(ctx: { query?: unknown; body?: unknown }): string | null {
  for (const src of [ctx.query, ctx.body])
    if (src && typeof src === "object" && typeof (src as Record<string, unknown>).client_id === "string") return (src as Record<string, string>).client_id;
  return null;
}

export const NOT_ALLOWED =
  "This app isn't allowed to connect to Kuriko here. A Kuriko admin can allow it in policy.yaml (clients), then run kuriko policy apply.";
