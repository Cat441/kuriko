import { connect, type Sql } from "@kuriko/db/client";
import { env } from "./env.ts";

let sql: Sql | undefined;
/**
 * kuriko-web's one postgres.js pool, shared by everything in it except Better Auth (which has its
 * own, lib/auth.ts). One pool per instance, not one per module, keeps the database under its limit.
 */
export const db = () => (sql ??= connect(env.databaseUrl, { max: 3 }));
