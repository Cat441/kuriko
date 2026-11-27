// Who counts as the company: people whose email is at one of the install's own domains. The IdP
// decides who can sign in at all, but Entra and Okta also let in guests and partners, so Kuriko
// checks the domain itself (kuriko-web at sign-in, the gateway on every token). A grant to
// `everyone` means everyone at these domains whom the IdP lets in.

/** The install's email domains, from a comma-separated setting (KURIKO_IDP_DOMAIN). */
export function parseEmailDomains(csv: string): string[] {
  const domains = csv.split(",").map((d) => d.trim().toLowerCase()).filter(Boolean);
  const bad = domains.filter((d) => !/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d));
  if (bad.length) throw new Error(`Not email domains: ${bad.join(", ")}`);
  if (!domains.length) throw new Error("No email domains given");
  return domains;
}

/**
 * Whether an email is at exactly one of the domains (not a subdomain of one: partners.acme.com is
 * not acme.com). Anything that isn't a plain address is refused.
 */
export function inEmailDomains(email: string, domains: readonly string[]): boolean {
  const at = email.lastIndexOf("@");
  if (at < 1 || email.indexOf("@") !== at || /\s/.test(email)) return false;
  return domains.includes(email.slice(at + 1).toLowerCase());
}

/**
 * Mailbox groups Google makes for every Workspace domain (abuse@, postmaster@), and the .guest.google
 * copies it makes of groups: never teams anyone made, so lists of groups leave them out. Shared by
 * `kuriko groups` and the Share panel's search.
 */
export const isSystemGroup = (email: string) => {
  const e = email.toLowerCase();
  return e.endsWith(".guest.google") || /^(abuse|postmaster)@/.test(e);
};
