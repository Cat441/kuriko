import { readFile } from "node:fs/promises";
import type { CloudAdapter } from "@kuriko/adapter-core";
import { createAuthedFetch, createGcpAdapter } from "@kuriko/adapter-gcp";
import { createLocalAdapter, localDataDir } from "@kuriko/adapter-local";
import { parseEmailDomains } from "@kuriko/access";
import { connect, migrate } from "@kuriko/db";
import { createVerifier } from "./auth.ts";
import { createConnectorReader } from "./connectors.ts";
import { createConnections } from "./connections.ts";
import { demoCrmFetch } from "./demo-crm.ts";
import { startGateway } from "./app.ts";
import { createActivity } from "./activity.ts";
import { fileURLToPath } from "node:url";

const env = (name: string, fallback?: string) => {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing required env var ${name}`);
  return v;
};

async function cloudAdapter(cloud: string): Promise<CloudAdapter> {
  switch (cloud) {
    case "local":
      // A cloud on this machine: tools build and run with Docker, their addresses on KURIKO_LOCAL_TOOLS_PORT.
      // Kuriko stores those addresses, so the port stays put; the data dir keeps them serving across restarts.
      return createLocalAdapter({
        secrets: JSON.parse(await readFile(env("KURIKO_LOCAL_SECRETS_FILE"), "utf8")),
        serve: { port: Number(env("KURIKO_LOCAL_TOOLS_PORT", "4000")) },
        // Outside the repository unless set: kuriko-web's dev server would refresh pages on every write.
        dataDir: process.env.KURIKO_LOCAL_DATA_DIR || localDataDir(fileURLToPath(new URL("../../../", import.meta.url))),
      });
    case "gcp":
      // Credentials come from the gateway's own service account; the only one allowed to read secrets.
      return createGcpAdapter({
        project: env("KURIKO_GCP_PROJECT"),
        region: env("KURIKO_GCP_REGION"),
        kmsKey: env("KURIKO_GCP_KMS_KEY"),
        toolServiceAccount: env("KURIKO_GCP_TOOL_SERVICE_ACCOUNT"),
        builderServiceAccount: env("KURIKO_GCP_BUILDER_SERVICE_ACCOUNT"),
        sourcesBucket: env("KURIKO_GCP_SOURCES_BUCKET"),
        logsBucket: env("KURIKO_GCP_BUILD_LOGS_BUCKET"),
        toolsRepository: env("KURIKO_GCP_TOOLS_REPOSITORY"),
        // Tools' traffic leaves through this subnet, whose network leads nowhere (security review S6).
        toolSubnetwork: env("KURIKO_GCP_TOOLS_SUBNETWORK"),
        // Tags on the gateway's own service, one per tool's address, made by Terraform (comma-separated).
        toolAddressTags: env("KURIKO_TOOL_ADDRESS_TAGS").split(",").filter(Boolean),
      });
    default:
      throw new Error(`KURIKO_CLOUD=${cloud} isn't supported (local, gcp)`);
  }
}

const adapter = await cloudAdapter(env("KURIKO_CLOUD", "local"));

const sql = connect(env("DATABASE_URL"));
// On a cloud install the gateway signs in as its own role, which can't change the schema: the migrate
// job does that before a new version serves (packages/db roles.ts). The local stack migrates here.
if (adapter.name === "local") {
  const applied = await migrate(sql);
  if (applied.length) console.log(`[gateway] applied migrations: ${applied.join(", ")}`);
}

const issuer = env("OIDC_ISSUER");
// Only the company's own accounts: required on a cloud install, optional for the local stack.
const domains = process.env.KURIKO_EMAIL_DOMAINS || (adapter.name === "local" ? "" : env("KURIKO_EMAIL_DOMAINS"));
const oidc = {
  issuer,
  groupsClaim: env("OIDC_GROUPS_CLAIM", "groups"),
  jwksUrl: process.env.OIDC_JWKS_URL || undefined,
  ...(domains ? { emailDomains: parseEmailDomains(domains) } : {}),
};
const port = Number(env("PORT", "3939"));
const publicUrl = process.env.PUBLIC_URL || `http://localhost:${port}`;
// Per-person data sources: each person's own account, connected once, tokens sealed with the install's key.
const connections = createConnections({ sql, cloud: adapter, redirectUri: () => `${publicUrl}/connect/callback` });
const connectors = createConnectorReader(adapter.secrets, {
  connections,
  // BigQuery is read as the gateway's own Google identity, so it only works on Google Cloud.
  ...(adapter.name === "gcp" ? { googleFetch: createAuthedFetch(), project: env("KURIKO_GCP_PROJECT") } : {}),
  // The local cloud only: the Demo CRM that `npm run try` runs answers for https://crm.demo.kuriko.test.
  ...(adapter.name === "local" ? { apiFetch: demoCrmFetch(process.env.KURIKO_DEMO_CRM_URL || "http://localhost:4100") } : {}),
});
// How tools are used, for their Analytics pages: counted in memory, written every few seconds.
const activity = createActivity(sql);
const gw = await startGateway({
  port,
  activity,
  publicUrl: process.env.PUBLIC_URL,
  connections,
  issuer,
  sql,
  connectors,
  cloud: adapter,
  verify: createVerifier({ ...oidc, audience: env("OIDC_AUDIENCE", "kuriko-gateway"), requireTyp: process.env.OIDC_REQUIRE_TYP || undefined }),
  // Passes for opening tools are signed by the same issuer, for a different audience.
  verifyPass: (audience) => createVerifier({ ...oidc, audience }),
  webUrl: env("KURIKO_WEB_URL", new URL(issuer).origin),
  eventsAccount: process.env.KURIKO_EVENTS_SERVICE_ACCOUNT || undefined,
});
console.log(`[gateway] MCP on ${gw.url}/mcp (issuer ${issuer})`);

const shutdown = async () => {
  await gw.close().catch(() => {});
  await activity.stop().catch(() => {});
  await connectors.close();
  await sql.end({ timeout: 5 });
  process.exit(0);
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
