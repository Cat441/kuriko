/**
 * Where to send the browser after SSO when sign-in was started by an OAuth client (e.g. Claude
 * Code). Better Auth only carries OAuth context across social sign-in, not SSO, so the login page
 * points SSO's callbackURL back at the authorize endpoint with the original request. With a session
 * now in place, authorization simply continues (to consent, then back to the client).
 *
 * Better Auth's signature parameters are dropped: the authorize endpoint re-validates the client,
 * redirect URI and PKCE itself, so nothing here is trusted beyond a normal authorize request.
 * Returns null when this isn't an OAuth sign-in.
 */
export function resumeAuthorizeUrl(search: string, authBasePath = "/api/auth"): string | null {
  const params = new URLSearchParams(search);
  if (!params.has("client_id") || !params.has("response_type")) return null;
  for (const key of [...params.keys()]) if (key === "sig" || key === "exp" || key.startsWith("ba_") || key === "error" || key === "error_description") params.delete(key);
  params.delete("prompt"); // "login" was what brought us here; don't loop
  return `${authBasePath}/oauth2/authorize?${params.toString()}`;
}

/**
 * Where to go after signing in when something other than an OAuth client sent the person here
 * (opening a tool). Only paths on this site: never another origin, so it can't be an open redirect.
 */
export function safeNext(next: string | null | undefined): string | null {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.includes("\\")) return null;
  try {
    const u = new URL(next, "http://x");
    return u.origin === "http://x" ? `${u.pathname}${u.search}` : null;
  } catch {
    return null;
  }
}
