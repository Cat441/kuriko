// Gets a checkout ready to run against the dev stack (`npm run dev:up`): the apps' .env files (from
// their .env.example, only if missing), the database (Kuriko's schema, kuriko-web's sign-in tables),
// and dev policy matching the Keycloak realm. Safe to run again at any time.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { connect, migrate } from "@kuriko/db";

const root = fileURLToPath(new URL("../", import.meta.url));
for (const app of ["web", "gateway"]) {
  const env = `${root}apps/${app}/.env`;
  if (existsSync(env)) continue;
  copyFileSync(`${root}apps/${app}/.env.example`, env);
  console.log(`created apps/${app}/.env from .env.example (dev-only values)`);
}

const url = process.env.DATABASE_URL ?? "postgres://kuriko:kuriko@localhost:54329/kuriko";
const sql = connect(url, { max: 1 });
try {
  const applied = await migrate(sql);
  console.log(applied.length ? `applied: ${applied.join(", ")}` : "schema up to date");
  const seed = await readFile(new URL("./seed.sql", import.meta.url), "utf8");
  await sql.begin((tx) => tx.unsafe(seed));
  console.log("seeded dev policy");
} finally {
  await sql.end();
}

// kuriko-web's sign-in tables (Better Auth), with its own settings. Without them every page fails.
console.log("kuriko-web's sign-in tables (on a new database Better Auth first reports them missing, then creates them):");
execFileSync("npm", ["run", "--silent", "auth:migrate", "-w", "@kuriko/web"], { cwd: root, stdio: "inherit" });
