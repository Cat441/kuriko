// One person per email address. Tools, connections and records follow a person's email, so a token
// counts only if its person (`sub`) is the one who holds that address now (packages/db checkPerson).
// That stops someone given a former colleague's address from inheriting their connected accounts
// and tools, and ends a removed person's tokens at once, not when they expire.
import { checkPerson, type Sql } from "@kuriko/db";
import { AuthError, type VerifyAccessToken } from "./auth.ts";

export function holderOnly(sql: Sql, verify: VerifyAccessToken): VerifyAccessToken {
  return async (token) => {
    const claims = await verify(token);
    if (!claims.subject) throw new AuthError("token has no subject");
    const check = await checkPerson(sql, claims.email, claims.subject);
    if (check === "removed") throw new AuthError("removed from this Kuriko");
    if (check === "someone-else") throw new AuthError("this email address belongs to someone else in Kuriko");
    return claims;
  };
}
