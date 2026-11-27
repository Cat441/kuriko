import "server-only";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { canAdminister, resolvePrincipal, type Principal } from "@kuriko/access";
import { loadPolicy, consumeAdminCheck } from "@kuriko/db/client";
import { adminHref, type AdminPath } from "./admin-pages.ts";
import { getAuth } from "./auth.ts";
import { db } from "./principal.ts";

type Search = Record<string, string | string[] | undefined>;

export type AdminGate = { ok: true; p: Principal } | { ok: false; retry: string };

/**
 * Every admin page starts here, on every load. Being an admin comes only from SSO, checked again
 * each time: a page load without a fresh check goes back through the IdP (silently while the person
 * is signed in there), which re-reads their groups, and comes back with a check good for one load.
 * Anyone who isn't an admin by those groups gets the same answer as a missing page.
 *
 * A check that comes back unusable isn't retried automatically, so nothing can loop through the IdP:
 * the page offers to try again instead.
 */
export async function requireAdmin(path: AdminPath, q: Search): Promise<AdminGate> {
  const here = adminHref(path, q);
  const session = await getAuth().api.getSession({ headers: await headers(), query: { disableCookieCache: true } });
  if (!session) redirect(`/sign-in?next=${encodeURIComponent(here)}`);
  const recheck = `/admin/check?to=${encodeURIComponent(here)}`;

  const check = typeof q.check === "string" ? q.check : null;
  if (!check) redirect(recheck);
  if (!(await consumeAdminCheck(db(), { id: check, userId: session.user.id, path, sessionId: session.session.id }))) return { ok: false, retry: recheck };

  // Sign-in has just written the groups the IdP sent (or Workspace has), so these are current.
  const user = session.user as typeof session.user & { idpGroups?: string[] | string | null };
  const groups = typeof user.idpGroups === "string" ? JSON.parse(user.idpGroups) : (user.idpGroups ?? []);
  const p = resolvePrincipal({ email: user.email, name: user.name, idpGroups: groups }, await loadPolicy(db()));
  if (!canAdminister(p)) notFound();
  return { ok: true, p };
}
