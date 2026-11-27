import type { ReactNode } from "react";
import type { Principal } from "@kuriko/access";
import { AppHeader } from "@/components/app-header.tsx";
import { KURIKO_COLORS, WriteOn } from "@/components/brand.tsx";
import { ShieldCheck, buttonClass, cx } from "@/components/ui.tsx";
import { ADMIN_PAGES, type AdminPath } from "@/lib/admin-pages.ts";
import { env } from "@/lib/env.ts";
import { describeVersion } from "@/lib/version.ts";
import { DropCheck } from "./drop-check.tsx";

/**
 * The frame of every admin page. Links are plain <a>, never Next's <Link>: each admin page load must
 * be a full page load that goes through its own SSO check, so nothing is prefetched or swapped in.
 */
export function AdminShell({ p, active, title, intro, children }: { p: Principal; active: AdminPath; title: string; intro: ReactNode; children: ReactNode }) {
  return (
    <div className="relative flex flex-1 flex-col">
      <AppHeader p={p} inAdmin />
      <DropCheck />
      <main className="mx-auto w-full max-w-5xl flex-1 px-6 pb-24">
        <nav aria-label="Admin" className="-mx-1 mt-8 flex gap-1 overflow-x-auto border-b">
          {ADMIN_PAGES.map((page) => (
            <a
              key={page.path}
              href={page.path}
              aria-current={page.path === active ? "page" : undefined}
              className={cx(
                "-mb-px shrink-0 border-b-2 px-3 py-2.5 text-sm transition-colors",
                page.path === active ? "border-foreground font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {page.title}
            </a>
          ))}
        </nav>
        <header className="mt-10">
          <WriteOn className="text-3xl">{title}</WriteOn>
          <div className="mt-2 max-w-2xl text-sm leading-relaxed text-pretty text-muted-foreground">{intro}</div>
        </header>
        <div className="mt-8">{children}</div>
        <p className="mt-16 flex items-center gap-1.5 text-xs text-muted-foreground">
          <ShieldCheck className="size-3.5 text-emerald-500" />
          Read-only. Access changes in the install&apos;s policy.yaml, with kuriko policy apply. Your admin access was checked with your SSO just now.
        </p>
        <p className="mt-2 text-xs text-muted-foreground">Kuriko {describeVersion(env.version).label}</p>
      </main>
    </div>
  );
}

/** When a check comes back unusable: ask, rather than send anyone through the IdP in a loop. */
export function AdminRetry({ retry }: { retry: string }) {
  return (
    <main className="flex flex-1 items-center justify-center px-6 py-16">
      <div className="w-full max-w-sm">
        <h1 className="text-2xl font-semibold tracking-tight">Check your admin access again</h1>
        <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
          Each admin page checks your access with your company&apos;s sign-in when it opens. That check has already been used or has run out, so this page can&apos;t show yet.
        </p>
        <a href={retry} className={buttonClass("primary", "md", "mt-6")}>
          Check again
        </a>
      </div>
    </main>
  );
}

/** A heading for a block within an admin page. */
export function Section({ title, detail, children, className }: { title: string; detail?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx("mt-12 first:mt-0", className)}>
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b pb-3">
        <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
        {detail && <p className="text-sm text-muted-foreground">{detail}</p>}
      </div>
      <div className="mt-4">{children}</div>
    </section>
  );
}

export function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx("rounded-xl border bg-card p-4 text-card-foreground", className)}>{children}</div>;
}

export function Stat({ label, value, note }: { label: string; value: ReactNode; note?: ReactNode }) {
  return (
    <Panel>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-2 text-2xl font-semibold tracking-tight tabular-nums">{value}</p>
      {note && <p className="mt-1 text-xs text-muted-foreground">{note}</p>}
    </Panel>
  );
}

/** A table that scrolls sideways on its own on a narrow screen, never the page. */
export function Table({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto rounded-xl border">
      <table className="w-full text-left text-sm">
        <thead className="border-b bg-muted/40 text-xs text-muted-foreground">
          <tr>
            {head.map((h) => (
              <th key={h} scope="col" className="px-4 py-2.5 font-medium whitespace-nowrap">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y">{children}</tbody>
      </table>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-xl border border-dashed px-6 py-8 text-center text-sm text-muted-foreground">{children}</p>;
}

const fmt = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
/** Times in UTC, said so: the server can't know the viewer's zone, and the audit log is in UTC. */
export const when = (d: Date | string) => `${fmt.format(new Date(d))} UTC`;

// Status colours, kept for these three states only, and always beside their word.
export const STATES = [
  { key: "allowed", label: "Allowed", color: "#0ca30c" },
  { key: "masked", label: "Masked", color: "#fab219" },
  { key: "denied", label: "Refused", color: "#d03b3b" },
] as const;

export function Result({ result, dot = true }: { result: "allowed" | "masked" | "denied"; dot?: boolean }) {
  const s = STATES.find((x) => x.key === result)!;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      {dot && <span aria-hidden className="size-2 rounded-full" style={{ background: s.color }} />}
      {s.label}
    </span>
  );
}


const ROLE_COLORS = { Admin: KURIKO_COLORS.circle, Builder: KURIKO_COLORS.square, Viewer: KURIKO_COLORS.triangle } as const;

export function RoleBadge({ role }: { role: Principal["role"] }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap text-foreground">
      <span aria-hidden className="size-1.5 rounded-full" style={{ background: ROLE_COLORS[role] }} />
      {role}
    </span>
  );
}
