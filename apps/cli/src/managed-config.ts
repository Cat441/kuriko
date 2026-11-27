// Managed installs: Kuriko runs a customer's install in a Google Cloud project of Kuriko's own, one
// project per customer (nothing shared between customers but the images). The parts that are pure:
// names, the operator's settings, and the setup sheet the customer's IT follows. No I/O here.

import { isEmail, type Answers, type OidcIdp } from "./config.ts";

/** Where managed installs go, set once per installs repo (Kuriko's own, not a customer's). */
export interface ManagedSettings {
  /** Kuriko's Google Cloud organization ID. */
  org: string;
  /** The folder customer projects are created in (its numeric ID). */
  folder: string;
  /** The billing account they're linked to. */
  billing: string;
}

/** The settings file, at the top of the installs repo. */
export const MANAGED_SETTINGS = "managed.json";

export function parseManagedSettings(text: string): ManagedSettings {
  const v = JSON.parse(text) as Partial<ManagedSettings>;
  if (!v.org || !/^\d+$/.test(v.org)) throw new Error(`${MANAGED_SETTINGS}: org must be an organization's numeric ID.`);
  if (!v.folder || !/^\d+$/.test(v.folder)) throw new Error(`${MANAGED_SETTINGS}: folder must be a folder's numeric ID.`);
  if (!v.billing || !/^[0-9A-F]{6}-[0-9A-F]{6}-[0-9A-F]{6}$/.test(v.billing)) throw new Error(`${MANAGED_SETTINGS}: billing must be a billing account ID (XXXXXX-XXXXXX-XXXXXX).`);
  return { org: v.org, folder: v.folder, billing: v.billing };
}

/** A customer's name as a short label and project-ID part: "Acme Corp." -> "acme-corp". */
export function customerSlug(name: string): string {
  const s = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 18)
    .replace(/-+$/, "");
  return /^[a-z]/.test(s) ? s : `c-${s}`.slice(0, 18).replace(/-+$/, "");
}

/**
 * A managed install's project display name: "Kuriko <customer>". Google allows only letters, digits,
 * spaces, hyphens, single quotes and ! there (no dots), up to 30 characters.
 */
export function managedProjectName(customer: string): string {
  const name = `Kuriko ${customer}`.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9 '!-]+/g, " ").replace(/\s+/g, " ").trim();
  return name.slice(0, 30).trim();
}

/** A managed install's project ID: km-<customer>-<4 digits> (at most 30 characters). */
export const managedProjectId = (slug: string, n: number) => `km-${slug}-${String(n).padStart(4, "0")}`;

/** Email domains, as typed ("acme.com, acme.co.uk"): lowercase, valid, at least one. Null if any isn't. */
export function parseDomains(text: string): string[] | null {
  const ds = text.split(/[\s,]+/).map((d) => d.trim().toLowerCase()).filter(Boolean);
  if (!ds.length || !ds.every((d) => /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d))) return null;
  return [...new Set(ds)];
}

/** Whether an email is at one of the domains (the only people who can sign in). */
export const atDomains = (email: string, domains: readonly string[]) => isEmail(email) && domains.includes(email.split("@")[1]!.toLowerCase());

/** A group as a token carries it: a name or an ID, no spaces at the ends, no quotes or newlines. */
export const isTokenGroup = (s: string) => /^[^\s"'\\][^"'\\\n]{0,254}$/.test(s) && s === s.trim();

/** What each provider calls its issuer, and an example, for the questions. */
export const ISSUER_HINTS: Record<OidcIdp["provider"], string> = {
  okta: "Your Okta address, like https://acme.okta.com",
  entra: "https://login.microsoftonline.com/<Directory (tenant) ID>/v2.0",
  other: "The provider's OIDC issuer URL (its discovery document is at <issuer>/.well-known/openid-configuration)",
};

export const PROVIDER_NAMES: Record<NonNullable<Answers["sso"]> | OidcIdp["provider"], string> = {
  "google-workspace": "Google Workspace",
  oidc: "OIDC",
  okta: "Okta",
  entra: "Microsoft Entra ID",
  other: "your sign-in provider",
};

/**
 * The setup sheet: everything the customer's IT does for their Kuriko, and what they send back. Kept
 * in the install's folder (SETUP_SHEET) and sent to the customer's contact. It has no secrets.
 */
export const SETUP_SHEET = "SETUP.md";

export function renderSetupSheet(a: Answers, u: { web: string; mcp: string; redirect: string; webServiceAccount: string }): string {
  if (!a.managed) throw new Error("Only managed installs have a setup sheet.");
  const domains = a.domain.split(",").join(", ");
  const sso = a.sso ?? "google-workspace";
  const provider = sso === "google-workspace" ? "google-workspace" : a.idp?.provider ?? "other";
  const head = `# Setting up Kuriko for ${a.managed.name}

Kuriko runs your install for you, in a Google Cloud project of its own that nobody else shares
(${a.project}, in ${a.region}). Your people sign in with ${PROVIDER_NAMES[provider]}, and only addresses at
${domains} can get in.

Kuriko's address: ${u.web}
For AI apps (MCP): ${u.mcp}

There's one thing to do in ${PROVIDER_NAMES[provider]}, below. It takes about 10 minutes.
`;
  const roles = `
## Who runs Kuriko

Kuriko gives roles by group, so you manage access where you already manage people:

- **${a.adminsGroup}**: Admins. They manage which data tools can use and who may use it, and see the audit log.
- **${a.buildersGroup}**: Builders. They build tools.
- Everyone else at ${domains} can sign in and use the tools shared with them.

${a.adminEmail} is the first admin, so make sure they're in ${a.adminsGroup}.
`;
  if (provider === "google-workspace")
    return `${head}
## Let Kuriko see group membership (Google Admin console)

Google doesn't tell apps which groups someone is in when they sign in, so Kuriko asks Google
directly. It needs the Groups Reader admin role for that: it can read group membership and nothing
else.

1. Open https://admin.google.com/ac/roles as a super admin and click **Groups Reader**.
2. Open **Admins** (or "Assign role"), then **Assign service accounts**.
3. Paste \`${u.webServiceAccount}\`, click **Add**, then **Assign role**.

Then tell your Kuriko contact it's done. It can take a few minutes to take effect.
${roles}
If ${a.adminsGroup} or ${a.buildersGroup} doesn't exist yet, create it at
https://admin.google.com/ac/groups (access: **Restricted**, no external members).
`;
  const claim = a.idp?.groupsClaim ?? "groups";
  const steps =
    provider === "okta"
      ? `1. In the Okta Admin Console: **Applications → Applications → Create App Integration**.
   Sign-in method **OIDC - OpenID Connect**, application type **Web Application**, then **Next**.
2. App integration name: **Kuriko**. Grant type: **Authorization Code** only.
3. Sign-in redirect URIs: \`${u.redirect}\`
   Sign-out redirect URIs: leave empty.
4. Assignments: **Allow everyone in your organization to access**, or limit it to the groups that
   should use Kuriko. Then **Save**.
5. On the app's **Sign On** tab, under **OpenID Connect ID Token**, **Edit**: Groups claim type
   **Filter**, Groups claim filter \`${claim}\` **Matches regex** \`.*\` (or a narrower pattern that still
   includes ${a.adminsGroup} and ${a.buildersGroup}). **Save**.
6. Send your Kuriko contact:
   - the **issuer**: your Okta address, like \`https://acme.okta.com\`
   - the **Client ID** (General tab)
   - the **Client secret**, through a link that expires (a 1Password or Bitwarden share), never in email or chat.`
      : provider === "entra"
        ? `1. In the Microsoft Entra admin center: **App registrations → New registration**.
   Name: **Kuriko**. Supported account types: **Accounts in this organizational directory only**.
   Redirect URI: platform **Web**, \`${u.redirect}\`. **Register**.
2. **Certificates & secrets → New client secret**. Copy its **Value** (shown once).
3. **Token configuration → Add optional claim**: token type **ID**, claim **email**. Accept the
   Microsoft Graph permission it offers.
4. **Token configuration → Add groups claim**: **Security groups**, and under ID choose **Group ID**.
   Kuriko then sees groups by their Object ID: ${a.adminsGroup} and ${a.buildersGroup} above are those IDs.
   If people are in more than 150 groups, use **Groups assigned to the application** instead and
   assign the groups under **Enterprise applications → Kuriko → Users and groups**.
5. Send your Kuriko contact:
   - the **issuer**: \`https://login.microsoftonline.com/<Directory (tenant) ID>/v2.0\` (the tenant ID is on the Overview page)
   - the **Application (client) ID** (Overview page)
   - the **client secret value**, through a link that expires (a 1Password or Bitwarden share), never in email or chat.`
        : `1. Create an OIDC application for Kuriko: a confidential **web** app using the authorization code
   flow with PKCE, asking for the scopes \`openid email profile\`.
2. Redirect (callback) URI: \`${u.redirect}\`
3. Make its ID token carry the person's \`email\`, \`email_verified\`, \`name\`, and their groups in a
   claim called \`${claim}\` (a list of group names or IDs).
4. Send your Kuriko contact:
   - the **issuer** URL (its discovery document is at \`<issuer>/.well-known/openid-configuration\`)
   - the **client ID**
   - the **client secret**, through a link that expires (a 1Password or Bitwarden share), never in email or chat.`;
  return `${head}
## Add Kuriko as an app in ${PROVIDER_NAMES[provider]}

${steps}
${roles}
The group names above are exactly as your sign-in token carries them${provider === "entra" ? " (Object IDs)" : ""}.
`;
}
