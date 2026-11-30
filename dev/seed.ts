// Gets a checkout ready to run against the dev stack (`npm run dev:up`): the apps' .env files (from
// their .env.example, only if missing), the database (Kuriko's schema, kuriko-web's sign-in tables),
// and dev policy matching the Keycloak realm. Safe to run again at any time.
import { execFileSync } from "node:child_process";
import { constants, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { connect, migrate } from "@kuriko/db";

const root = fileURLToPath(new URL("../", import.meta.url));
for (const app of ["web", "gateway"]) {
  const env = `${root}apps/${app}/.env`;
  let text: string | null = null;
  try {
    text = readFileSync(env, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (text !== null) {
    // The local cloud's data used to be kept in the repository, where kuriko-web's dev server saw every
    // write and refreshed open pages. It's outside it by default now: drop the old setting.
    const moved = text.replace(/^KURIKO_LOCAL_DATA_DIR=\.\.\/\.\.\/dev\/\.local-cloud\n/m, "");
    if (moved !== text) {
      writeFileSync(env, moved);
      console.log(`apps/${app}/.env: the local cloud's data is now kept outside the repository (~/.kuriko/local-cloud)`);
    }
    continue;
  }
  // Never over a .env made since it was read.
  copyFileSync(`${root}apps/${app}/.env.example`, env, constants.COPYFILE_EXCL);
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
