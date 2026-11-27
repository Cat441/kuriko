// Per-person connections to delegated data sources (api sources with oauth in policy.yaml): someone connects their own
// account once, and tools they use act as them there, so the source's own permissions decide what
// they see. Tokens are encrypted with the install's KMS key, with this person and source as the
// authenticated context: a token copied to another row, or read for anyone else, fails to decrypt.
// Nothing here ever returns a token outside the gateway.
import { createHash, randomBytes } from "node:crypto";
import type { CloudAdapter } from "@kuriko/adapter-core";
import { apiConfig, pick } from "@kuriko/access";
import type { Connector, Sql } from "@kuriko/db";

/** The person hasn't connected this source yet (or their connection stopped working). */
export class NotConnectedError extends Error {
  override name = "NotConnectedError";
  readonly connector: string;
  constructor(connector: Connector, why = "") {
    super(`Connect your ${connector.name} account first${why ? ` (${why})` : ""}: tools act as you there, seeing only what you can see.`);
    this.connector = connector.id;
  }
}

/** The source said no (a bad code, a revoked or expired refresh token): not worth retrying. */
export class OAuthRejected extends Error {
  override name = "OAuthRejected";
}

interface Stored {
  access_token: string;
  refresh_token?: string;
  /** Milliseconds since the epoch; absent if the token doesn't expire. */
  expires_at?: number;
}

export interface OAuthProvider {
  authorizeUrl(o: { clientId: string; redirectUri: string; state: string }): string;
  /** Exchanges a code (or a refresh token) for tokens, and says whose account it is. */
  token(o: { clientId: string; clientSecret: string; redirectUri: string; code?: string; refreshToken?: string }): Promise<Stored & { account?: string; workspace?: string }>;
}

/**
 * An OAuth provider, described rather than coded: the standard authorization-code flow (RFC 6749),
 * plus the few ways providers differ. An `api` source's comes from policy.yaml.
 */
export interface OAuthSpec {
  /** For messages: "HubSpot didn't accept the connection". */
  label: string;
  authorizeUrl: string;
  tokenUrl: string;
  scopes?: string[];
  scopeSeparator?: string;
  authorizeParams?: Record<string, string>;
  /** How the client secret is sent: in the form body (the default), or as HTTP Basic. */
  clientAuth?: "body" | "basic";
  /** Where the account's email or name is in the token answer (dotted paths, first found wins). */
  account?: string[];
  workspace?: string;
}

export function oauthProvider(spec: OAuthSpec, fetcher: typeof fetch = fetch): OAuthProvider {
  return {
    authorizeUrl: ({ clientId, redirectUri, state }) => {
      const u = new URL(spec.authorizeUrl);
      for (const [k, v] of Object.entries(spec.authorizeParams ?? {})) u.searchParams.set(k, v);
      u.searchParams.set("client_id", clientId);
      u.searchParams.set("response_type", "code");
      u.searchParams.set("redirect_uri", redirectUri);
      u.searchParams.set("state", state);
      if (spec.scopes?.length) u.searchParams.set("scope", spec.scopes.join(spec.scopeSeparator ?? " "));
      return u.toString();
    },
    async token({ clientId, clientSecret, redirectUri, code, refreshToken }) {
      const grant: Record<string, string> = code ? { grant_type: "authorization_code", code, redirect_uri: redirectUri } : { grant_type: "refresh_token", refresh_token: refreshToken! };
      const basic = spec.clientAuth === "basic";
      if (!basic) Object.assign(grant, { client_id: clientId, client_secret: clientSecret });
      const res = await fetcher(spec.tokenUrl, {
        method: "POST",
        redirect: "manual",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
          ...(basic ? { authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}` } : {}),
        },
        body: new URLSearchParams(grant).toString(),
      });
      const b = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
      const why = `${spec.label} didn't accept the connection: ${str(b.error_description) ?? str(b.error) ?? res.status}`;
      if (res.status === 400 || res.status === 401) throw new OAuthRejected(why);
      const access = str(b.access_token);
      if (!res.ok || !access) throw new Error(why);
      const expiresIn = Number(b.expires_in);
      return {
        access_token: access,
        ...(str(b.refresh_token) ? { refresh_token: str(b.refresh_token) } : {}),
        ...(expiresIn > 0 ? { expires_at: Date.now() + expiresIn * 1000 } : {}),
        account: (spec.account ?? []).map((p) => str(pick(b, p))).find(Boolean),
        workspace: spec.workspace ? str(pick(b, spec.workspace)) : undefined,
      };
    },
  };
}

/** An `api` source's OAuth, from its connector's config (policy.yaml's oauth block). */
export function apiOAuth(c: Connector, fetcher: typeof fetch = fetch): OAuthProvider {
  const o = apiConfig(c.config).oauth;
  if (!o) throw new Error(`${c.id} has no oauth in policy.yaml.`);
  return oauthProvider(
    {
      label: c.name,
      authorizeUrl: o.authorize_url,
      tokenUrl: o.token_url,
      ...(o.scopes ? { scopes: o.scopes } : {}),
      ...(o.scope_separator ? { scopeSeparator: o.scope_separator } : {}),
      ...(o.authorize_params ? { authorizeParams: o.authorize_params } : {}),
      ...(o.client_auth ? { clientAuth: o.client_auth } : {}),
      ...(o.account ? { account: [o.account] } : {}),
    },
    fetcher,
  );
}

const STATE_TTL = "10 minutes";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const context = (connector: string, email: string) => `kuriko-connection:v1:${connector}:${email.toLowerCase()}`;

export function createConnections(o: { sql: Sql; cloud: CloudAdapter; redirectUri: () => string; fetch?: typeof fetch }) {
  const { sql, cloud } = o;
  const provider = (c: Connector) => {
    if (c.kind !== "api" || c.credentialMode !== "delegated") throw new Error(`${c.id} isn't a per-person data source.`);
    return apiOAuth(c, o.fetch);
  };
  const client = async (c: Connector) => {
    const clientId = c.kind === "api" ? apiConfig(c.config).oauth?.client_id : undefined;
    if (typeof clientId !== "string" || !c.secretRef) throw new Error(`${c.id} has no OAuth client set up in policy.yaml.`);
    return { clientId, clientSecret: (await cloud.secrets.read({ id: c.secretRef })).trim() };
  };
  const seal = async (c: Connector, email: string, t: Stored) =>
    Buffer.from(await cloud.keys.encrypt(new TextEncoder().encode(JSON.stringify(t)), context(c.id, email)));

  async function save(c: Connector, email: string, t: Stored & { account?: string; workspace?: string }) {
    const { account, workspace, ...stored } = t;
    const token = await seal(c, email, stored);
    await sql`
      insert into user_connections (email, connector_id, token, account, workspace) values (${email.toLowerCase()}, ${c.id}, ${token}, ${account ?? null}, ${workspace ?? null})
      on conflict (email, connector_id) do update set token = excluded.token, account = coalesce(excluded.account, user_connections.account),
        workspace = coalesce(excluded.workspace, user_connections.workspace), updated_at = now()`;
  }

  return {
    /** Starts connecting: a single-use state, and where to send the person to approve. */
    async start(c: Connector, email: string) {
      const state = randomBytes(32).toString("base64url");
      await sql`delete from connect_states where expires_at < now()`;
      await sql`insert into connect_states (state_sha256, email, connector_id, expires_at)
                values (${sha256(state)}, ${email.toLowerCase()}, ${c.id}, now() + ${STATE_TTL}::interval)`;
      return { state, url: provider(c).authorizeUrl({ clientId: (await client(c)).clientId, redirectUri: o.redirectUri(), state }) };
    },
    /** Finishes connecting. The state is used up whatever happens. Returns who it was for. */
    async finish(state: string, code: string, load: (id: string) => Promise<Connector | null>) {
      const [row] = await sql<{ email: string; connector: string }[]>`
        delete from connect_states where state_sha256 = ${sha256(state)} and expires_at > now()
        returning email, connector_id as connector`;
      if (!row) throw new Error("That connect link expired or was already used. Start again from the tool.");
      const c = await load(row.connector);
      if (!c) throw new Error("That data source no longer exists.");
      const t = await provider(c).token({ ...(await client(c)), redirectUri: o.redirectUri(), code });
      await save(c, row.email, t);
      return { email: row.email, connector: c, account: t.account, workspace: t.workspace };
    },
    /** The person's token for a source, refreshed if it's about to expire. */
    async token(c: Connector, email: string): Promise<string> {
      const [row] = await sql<{ token: Buffer }[]>`select token from user_connections where email = ${email.toLowerCase()} and connector_id = ${c.id}`;
      if (!row) throw new NotConnectedError(c);
      let t: Stored;
      // A KMS failure is passed on as it is: it may be temporary, and the connection is kept.
      t = JSON.parse(new TextDecoder().decode(await cloud.keys.decrypt(new Uint8Array(row.token), context(c.id, email)))) as Stored;
      if (t.expires_at && t.expires_at < Date.now() + 60_000) {
        if (!t.refresh_token) throw new NotConnectedError(c, "it expired");
        try {
          const fresh = await provider(c).token({ ...(await client(c)), redirectUri: o.redirectUri(), refreshToken: t.refresh_token });
          await save(c, email, { refresh_token: t.refresh_token, ...fresh });
          return fresh.access_token;
        } catch (e) {
          if (!(e instanceof OAuthRejected)) throw e; // the source down or unreachable: try again later
          await this.disconnect(c.id, email);
          throw new NotConnectedError(c, "it expired");
        }
      }
      return t.access_token;
    },
    async disconnect(connector: string, email: string) {
      const r = await sql`delete from user_connections where email = ${email.toLowerCase()} and connector_id = ${connector} returning 1`;
      return r.length > 0;
    },
    /** What someone has connected (never tokens). */
    async list(email: string) {
      return [...(await sql<{ connector: string; name: string; account: string | null; workspace: string | null; connectedAt: Date }[]>`
        select u.connector_id as connector, c.name, u.account, u.workspace, u.created_at as "connectedAt"
        from user_connections u join connectors c on c.id = u.connector_id where u.email = ${email.toLowerCase()} order by c.name`)];
    },
  };
}

export type Connections = ReturnType<typeof createConnections>;
