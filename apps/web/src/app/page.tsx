import type { CSSProperties, ReactNode } from "react";
import { redirect } from "next/navigation";
import { SUPPORTED_CLIENTS, canBuild, canBuildTool, dataAccess, toolRole, type Principal } from "@kuriko/access";
import { listConnectors, myConnections, withDirectoryTeams } from "@kuriko/db/client";
import type { Tool } from "@kuriko/db/client";
import { archivedTools, currentPrincipal, db, visibleTools } from "@/lib/principal.ts";
import { RestoreTool } from "@/components/restore-tool.tsx";
import { DataAccess } from "@/components/data-access.tsx";
import { env } from "@/lib/env.ts";
import { KURIKO_COLORS, KurikoLogo, KurikoMark, ScribbleUnderline } from "@/components/brand.tsx";
import { BuildWith } from "@/components/build-with.tsx";
import { getPool } from "@/lib/auth.ts";
import { allowedClients } from "@/lib/mcp-clients.ts";
import { refreshTeams } from "@/lib/teams.ts";
import { Badge, Eyebrow, Lock, Terminal, cx } from "@/components/ui.tsx";
import { AppHeader as Header } from "@/components/app-header.tsx";

export const dynamic = "force-dynamic";

const rise = (d: string) => ({ "--d": d }) as CSSProperties;

export default async function Home() {
  const signedIn = await currentPrincipal();
  if (!signedIn) redirect("/sign-in");
  // Teams due a fresh read first, so a tool just shared with one of theirs is here (lib/teams.ts).
  await refreshTeams(db());
  const p = await withDirectoryTeams(db(), signedIn);
  const [tools, archived, connectors, connections] = await Promise.all([visibleTools(p), archivedTools(p), listConnectors(db()), myConnections(db(), p.email)]);
  // Yours, shared with you (or everyone) by someone else, and (for admins only) others' tools they
  // see only as an admin: what sharing alone would give them, without the Admin role.
  const mine = tools.filter((t) => t.ownerEmail === p.email);
  const asSharedWith = { ...p, role: "Viewer" as const };
  const shared = tools.filter((t) => t.ownerEmail !== p.email && toolRole(asSharedWith, t) !== null);
  const othersPrivate = tools.filter((t) => t.ownerEmail !== p.email && toolRole(asSharedWith, t) === null);
  const builder = canBuild(p);
  const first = p.name.split(" ")[0] || p.name;
  // Only the apps this install lets sign in (policy.yaml `clients`), in KNOWN_CLIENTS order.
  const allowed = builder ? new Set(await allowedClients(getPool())) : new Set<string>();
  const buildClients = SUPPORTED_CLIENTS.filter((c) => allowed.has(c.id)).map((c) => ({ id: c.id, name: c.name }));

  return (
    <div className="relative flex flex-1 flex-col">
      <Header p={p} />

      <main className="relative mx-auto w-full max-w-5xl flex-1 px-6 pb-24">
        <div aria-hidden className="kuriko-dots pointer-events-none absolute inset-x-0 -top-14 h-96 [mask-image:radial-gradient(ellipse_60%_60%_at_30%_20%,black,transparent)]" />

        <section className="relative pt-14 md:pt-20">
          <div className="kuriko-rise" style={rise("0ms")}>
            <Eyebrow>{env.idp.domain.split(",")[0]} · Kuriko</Eyebrow>
          </div>
          <h1 className="kuriko-rise mt-4 text-4xl leading-[1.1] font-semibold tracking-[-0.035em] text-balance md:text-5xl" style={rise("60ms")}>
            Hi {first}.{" "}
            <span className="text-muted-foreground">{builder ? "What are we " : "Here's what you can "}</span>
            <span className="relative inline-block font-display text-[0.8em] font-normal tracking-normal">
              {builder ? "building?" : "use."}
              <ScribbleUnderline className="absolute -bottom-3 left-0 h-3.5 w-full" delay="0.6s" />
            </span>
          </h1>
          <div className="kuriko-rise mt-6 flex flex-wrap items-center gap-2 text-sm text-muted-foreground" style={rise("140ms")}>
            <span>You&apos;re</span>
            <RoleBadge role={p.role} />
            {builder && <Badge tone="green">can build</Badge>}
            {p.groups.length > 0 && <span>· data through {p.groups.length === 1 ? "1 group" : `${p.groups.length} groups`}</span>}
          </div>
        </section>

        {(builder || mine.length > 0) && (
          <section className="kuriko-rise relative mt-14" style={rise("220ms")}>
            <SectionTitle title="Your tools" detail={mine.length ? `${mine.length} you own` : undefined} />
            {mine.length ? <ToolGrid tools={mine} p={p} /> : <EmptyTools builder={builder} />}
          </section>
        )}

        {archived.length > 0 && (
          <section className="kuriko-rise relative mt-14" style={rise("240ms")}>
            <SectionTitle title="Archived" detail="Nobody can open these until you restore them" />
            <ul className="mt-4 divide-y rounded-xl border">
              {archived.map((t) => (
                <li key={t.id} className="flex items-center justify-between gap-4 px-4 py-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{t.name}</p>
                    <p className="truncate text-xs text-muted-foreground">{t.description}</p>
                  </div>
                  <RestoreTool tool={t.id} />
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="kuriko-rise relative mt-14" style={rise("260ms")}>
          <SectionTitle title="Shared with you" detail={shared.length ? `${shared.length} from your team` : undefined} />
          {shared.length ? (
            <ToolGrid tools={shared} p={p} />
          ) : (
            <p className="mt-4 rounded-xl border border-dashed px-6 py-8 text-center text-sm text-muted-foreground">
              When someone shares a tool with everyone, it shows up here.
            </p>
          )}
        </section>

        {othersPrivate.length > 0 && (
          <section className="kuriko-rise relative mt-14" style={rise("280ms")}>
            <SectionTitle title="Private to others" detail="You can see these because you're an admin" />
            <ToolGrid tools={othersPrivate} p={p} />
          </section>
        )}

        {builder && (
          <section id="build" className="kuriko-rise relative mt-14 scroll-mt-20" style={rise("300ms")}>
            <BuildWith clients={buildClients} url={env.gatewayResource} />
          </section>
        )}

        <section className="kuriko-rise relative mt-14" style={rise("380ms")}>
          <SectionTitle title="Your data access" detail="From your groups, set by your Kuriko admins" />
          <DataAccess sources={dataAccess(p)} connectors={connectors} connections={connections} tools={tools} />
        </section>
      </main>
    </div>
  );
}

function RoleBadge({ role }: { role: Principal["role"] }) {
  const color = { Admin: KURIKO_COLORS.circle, Builder: KURIKO_COLORS.square, Viewer: KURIKO_COLORS.triangle }[role];
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium text-foreground">
      <span aria-hidden className="size-1.5 rounded-full" style={{ background: color }} />
      <span data-testid="role">{role}</span>
    </span>
  );
}

function SectionTitle({ title, detail }: { title: string; detail?: string }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2 border-b pb-3">
      <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
      {detail && <p className="text-sm text-muted-foreground">{detail}</p>}
    </div>
  );
}

function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx("rounded-xl border bg-card p-4 text-card-foreground", className)}>{children}</div>;
}

function ToolGrid({ tools, p }: { tools: Tool[]; p: Principal }) {
  return (
    <ul className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {tools.map((t, i) => (
        <ToolCard key={t.id} tool={t} mine={t.ownerEmail === p.email} manage={canBuildTool(p, t)} index={i} />
      ))}
    </ul>
  );
}

const SHAPE_ORDER = ["circle", "square", "triangle"] as const;

function ToolCard({ tool, mine, manage, index }: { tool: Tool; mine: boolean; manage: boolean; index: number }) {
  // Every tool opens in Kuriko, on the app itself; owners and builders also get its deployments there.
  const href = manage || tool.liveUrl ? `/tools/${tool.id}` : null;
  const shape = SHAPE_ORDER[index % 3]!;
  return (
    <li className="relative">
      {/* The card is the link. Tools open through Kuriko, signed in. */}
      {href ? <a href={href} className="absolute inset-0 z-10 rounded-xl" aria-label={`Open ${tool.name}`} /> : null}
      <Panel className="flex h-full flex-col gap-3 transition-colors hover:border-foreground/20">
        <div className="flex items-start justify-between gap-3">
          <span aria-hidden className="flex size-9 items-center justify-center rounded-lg bg-muted">
            <svg viewBox="0 0 20 20" className="size-4">
              {shape === "circle" && <circle cx="10" cy="10" r="7" fill={KURIKO_COLORS.circle} />}
              {shape === "square" && <rect x="3.5" y="3.5" width="13" height="13" rx="2" fill={KURIKO_COLORS.square} />}
              {shape === "triangle" && <path d="M10 3 L17.5 16.5 L2.5 16.5 Z" fill={KURIKO_COLORS.triangle} />}
            </svg>
          </span>
          {tool.visibility === "org" ? <Badge tone="green">everyone</Badge> : tool.shares.length ? <Badge tone="outline">shared</Badge> : <Badge tone="outline"><Lock className="size-3" />private</Badge>}
        </div>
        <div className="flex-1">
          <h3 className="font-medium">{tool.name}</h3>
          {tool.description && <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">{tool.description}</p>}
        </div>
        <p className="text-xs text-muted-foreground">
          {mine ? "Yours" : `By ${tool.ownerEmail}`}
          {!tool.liveUrl && " · not published yet"}
        </p>
      </Panel>
    </li>
  );
}

function EmptyTools({ builder }: { builder: boolean }) {
  return (
    <div className="mt-4 flex flex-col items-center rounded-xl border border-dashed px-6 py-12 text-center">
      <KurikoMark className="size-14 opacity-90" />
      <p className="mt-4 font-medium">No tools yet</p>
      <p className="mt-1 max-w-sm text-sm text-pretty text-muted-foreground">
        {builder
          ? "Build the first one with your AI app (below). It starts private to you; share it with everyone when it's ready."
          : "Tools you build show up here."}
      </p>
      {builder && (
        <a href="#build" className="mt-4 inline-flex items-center gap-1 text-sm font-medium">
          <Terminal className="size-4" /> Set up your AI app
        </a>
      )}
    </div>
  );
}
