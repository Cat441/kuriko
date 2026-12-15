// Where the person signing in comes from: the IdP's userinfo endpoint (@better-auth/sso's default), or
// the ID token alone. The ID token is verified against the IdP's keys either way; some IdPs leave the
// groups out of userinfo, and then only the ID token says who's in which group.

/** Entra's discovery names Microsoft Graph's userinfo, which never sends groups (and email only sometimes). */
const ENTRA = /^https:\/\/login\.microsoftonline\.com$/;
/** Cognito's userinfo sends the user's attributes only: never cognito:groups. */
const COGNITO = /^https:\/\/cognito-idp\.[a-z0-9-]+\.amazonaws\.com$/;

/** Whether to take the person from the ID token alone, skipping userinfo, for this issuer. */
export function personFromIdToken(issuer: string): boolean {
  const origin = new URL(issuer).origin;
  return ENTRA.test(origin) || COGNITO.test(origin);
}
