/**
 * Kuriko's cookie settings for https installs: every cookie Better Auth makes is a __Host- cookie
 * (Secure, Path=/, no Domain). Browsers refuse a __Host- cookie from any other host, so a page on a
 * subdomain (a tool, once tools get their own) can't plant a session, signing you in as someone else,
 * or a sign-in state. Better Auth would otherwise put __Secure- in front of whatever name it's given,
 * which a subdomain *can* set, so its own prefixing is turned off and Secure is set here instead.
 */
export const HOST_COOKIES = {
  useSecureCookies: false,
  cookiePrefix: "__Host-kuriko",
  defaultCookieAttributes: { secure: true, path: "/" },
} as const;

/** Only https can carry __Host- cookies; the local stack (http) keeps Better Auth's defaults. */
export const cookieSettings = (baseUrl: string) => (baseUrl.startsWith("https://") ? { advanced: HOST_COOKIES } : {});
