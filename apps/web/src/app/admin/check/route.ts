// Starts the SSO round trip an admin page needs on every load (see requireAdmin). First silently
// (prompt=none: no screen while the person is still signed in at the IdP); if the IdP needs them to
// sign in again, once more with its sign-in screen. Either way the IdP sends their groups as they
// are now, and they come back to the page with a one-time check.
import { NextResponse } from "next/server";
import { startAdminCheck } from "@kuriko/db/client";
import { adminTarget } from "@/lib/admin-pages.ts";
import { getAuth } from "@/lib/auth.ts";
import { env } from "@/lib/env.ts";
import { db } from "@/lib/principal.ts";

/** What an IdP answers prompt=none with when it needs the person (OIDC Core 3.1.2.6). */
const NEEDS_PERSON = new Set(["login_required", "interaction_required", "consent_required", "account_selection_required"]);

const go = (to: string, cookies: string[] = []) => {
  const res = NextResponse.redirect(new URL(to, env.baseUrl), 302);
  for (const c of cookies) res.headers.append("set-cookie", c);
  res.headers.set("cache-control", "no-store");
  return res;
};

export async function GET(request: Request) {
  const url = new URL(request.url);
  const to = adminTarget(url.searchParams.get("to"));
  if (!to) return new Response("Not found", { status: 404 });

  const auth = getAuth();
  const session = await auth.api.getSession({ headers: request.headers, query: { disableCookieCache: true } });
  if (!session) return go(`/sign-in?next=${encodeURIComponent(to.href)}`);

  const error = url.searchParams.get("error");
  const interactive = url.searchParams.get("interactive") === "1";
  if (error && (interactive || !NEEDS_PERSON.has(error))) return go(`/sign-in?error=${encodeURIComponent(error)}&next=${encodeURIComponent(to.href)}`);
  const silent = !error;

  const id = await startAdminCheck(db(), { userId: session.user.id, path: to.path, fromSession: session.session.id });
  const { headers, response } = await auth.api.signInSSO({
    headers: request.headers,
    returnHeaders: true,
    body: {
      providerId: env.idp.providerId,
      callbackURL: `${to.href}${to.href.includes("?") ? "&" : "?"}check=${id}`,
      errorCallbackURL: `/admin/check?to=${encodeURIComponent(to.href)}${silent ? "" : "&interactive=1"}`,
      loginHint: session.user.email,
      ...(silent ? { additionalParams: { prompt: "none" } } : {}),
    },
  });
  if (!response?.url) return go(`/sign-in?error=invalid_callback&next=${encodeURIComponent(to.href)}`);
  return go(response.url, headers.getSetCookie());
}
