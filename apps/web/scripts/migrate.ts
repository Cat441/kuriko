// Applies Kuriko's migrations and Better Auth's schema. Run before starting the web app.
import { getMigrations } from "better-auth/db/migration";
import { getSchema } from "better-auth/db";
import { applyGatewayRole, applyWebRole, connect, migrate } from "@kuriko/db";
import { IDP_RECHECK_S, getAuth, getPool } from "../src/lib/auth.ts";

const sql = connect(process.env.DATABASE_URL!, { max: 1 });
try {
  const applied = await migrate(sql);
  console.log(applied.length ? `kuriko: applied ${applied.join(", ")}` : "kuriko: schema up to date");
  const { toBeCreated, toBeAdded, runMigrations } = await getMigrations(getAuth().options);
  await runMigrations();
  console.log(`auth: ${toBeCreated.length} tables created, ${toBeAdded.length} tables altered`);
  // Sessions from before they were capped (lib/auth.ts IDP_RECHECK_S) end on the same terms.
  const capped = await getPool().query(`update session set "expiresAt" = "createdAt" + make_interval(secs => $1) where "expiresAt" > "createdAt" + make_interval(secs => $1)`, [IDP_RECHECK_S]);
  if (capped.rowCount) console.log(`auth: ${capped.rowCount} older sessions now end a day after their sign-in`);
  // Last, once every table (Kuriko's and Better Auth's) exists: the gateway's own role reaches only
  // the tables it uses, never kuriko-web's sign-in state. Its password is set from the gateway's
  // database URL, which the CLI keeps in Secret Manager (never in Terraform state).
  const gatewayUrl = process.env.KURIKO_GATEWAY_DATABASE_URL;
  if (gatewayUrl) console.log(`kuriko: gateway role ${await applyGatewayRole(sql, gatewayUrl)} up to date`);
  // kuriko-web's own role: every privilege on Better Auth's tables (as its schema lists them for this
  // config, plugins included), and only what its pages use of Kuriko's.
  const webUrl = process.env.KURIKO_WEB_DATABASE_URL;
  if (webUrl) console.log(`kuriko: web role ${await applyWebRole(sql, webUrl, Object.keys(getSchema(getAuth().options)))} up to date`);
} finally {
  await sql.end();
  await getPool().end();
}
