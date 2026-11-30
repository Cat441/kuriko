// The admin pages, and the only places an admin check may send someone back to.

// In the order the admin sidebar shows them, under their group's heading (none for Overview).
export const ADMIN_PAGES = [
  { path: "/admin", title: "Overview", group: null },
  { path: "/admin/people", title: "People", group: "Access" },
  { path: "/admin/access", title: "Access", group: "Access" },
  { path: "/admin/data", title: "Data sources", group: "Access" },
  { path: "/admin/requests", title: "Requests", group: "Access" },
  { path: "/admin/tools", title: "Tools", group: "Tools" },
  { path: "/admin/reviews", title: "Reviews", group: "Tools" },
  { path: "/admin/analytics", title: "Analytics", group: "Tools" },
  { path: "/admin/install", title: "Install", group: "Install" },
  { path: "/admin/usage-report", title: "Usage report", group: "Install" },
] as const;

export type AdminPath = (typeof ADMIN_PAGES)[number]["path"];

const PATHS = new Set<string>(ADMIN_PAGES.map((p) => p.path));
const EMAIL = /^[^\s@<>"']{1,200}@[^\s@<>"']{1,200}$/;

/** Query parameters an admin page takes (and keeps across its check). Everything else is dropped. */
const KEEP: Record<string, (v: string) => boolean> = { as: (v) => EMAIL.test(v) };

/**
 * An admin page to go back to after the check, from untrusted input: one of the pages above, with
 * only the parameters it takes. Anything else is null.
 */
export function adminTarget(to: string | null | undefined): { path: AdminPath; href: string } | null {
  if (!to || !to.startsWith("/") || to.startsWith("//") || to.includes("\\")) return null;
  let u: URL;
  try {
    u = new URL(to, "http://x");
  } catch {
    return null;
  }
  if (u.origin !== "http://x" || !PATHS.has(u.pathname)) return null;
  const kept = new URLSearchParams();
  // Own keys only: ?constructor=… or ?toString=… must not find Object's methods and be kept.
  for (const [k, v] of u.searchParams) if (Object.hasOwn(KEEP, k) && KEEP[k]!(v) && !kept.has(k)) kept.set(k, v);
  return { path: u.pathname as AdminPath, href: kept.size ? `${u.pathname}?${kept}` : u.pathname };
}

/** Where a page goes back to, from its path and search params (the check itself left out). */
export function adminHref(path: AdminPath, q: Record<string, string | string[] | undefined>): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (typeof v === "string") params.set(k, v);
  return adminTarget(params.size ? `${path}?${params}` : path)!.href;
}
