import type { ReactNode } from "react";
import type { ResourceAccess, SourceAccess } from "@kuriko/access";
import type { Connector, MyConnection, Tool } from "@kuriko/db/client";
import { SourceMark } from "./source-mark.tsx";
import { Check, EyeOff, Filter, Lock, PenLine, Plug, ShieldCheck, cx } from "./ui.tsx";

// "Your data access" on the home page: one row per data source, saying in plain words what you get
// from each of its tables, what's hidden, whether it needs your own account connected, and which
// tools you can open use it.

const baseUrlOf = (c: Connector | null) => (typeof c?.config.base_url === "string" ? c.config.base_url : undefined);

const KIND: Record<string, string> = { postgres: "Postgres", bigquery: "BigQuery", snowflake: "Snowflake", api: "API" };

export function DataAccess(props: { sources: SourceAccess[]; connectors: Connector[]; connections: MyConnection[]; tools: Tool[] }) {
  const { sources, connectors, connections, tools } = props;
  if (!sources.length)
    return (
      <div className="mt-4 flex items-start gap-3 rounded-xl border bg-card p-4 text-sm text-muted-foreground">
        <Lock className="mt-0.5 size-4 shrink-0" />
        <p>None of your groups grant any data yet. When an admin connects a data source and gives one of your groups access, it shows up here.</p>
      </div>
    );

  return (
    <>
      <ul className="mt-4 divide-y overflow-hidden rounded-xl border bg-card text-card-foreground" data-testid="data-access">
        {sources.map((s) => {
          const c = connectors.find((x) => x.id === s.connector);
          const usedBy = tools.filter((t) => t.needs.some((n) => n.connector === s.connector));
          return (
            <Source
              key={s.connector}
              source={s}
              connector={c ?? null}
              connection={c?.credentialMode === "delegated" ? (connections.find((x) => x.connector === s.connector) ?? null) : undefined}
              usedBy={usedBy}
            />
          );
        })}
      </ul>
      <p className="mt-4 flex items-center gap-1.5 text-xs text-muted-foreground">
        <ShieldCheck className="size-3.5 text-emerald-500" />
        Tools only ever reach data through Kuriko, as the person using them. Every request is in the audit log.
      </p>
    </>
  );
}

function Source({ source, connector, connection, usedBy }: { source: SourceAccess; connector: Connector | null; connection: MyConnection | null | undefined; usedBy: Tool[] }) {
  const name = connector?.name ?? source.connector;
  const kind = connector ? (KIND[connector.kind] ?? connector.kind) : null;
  const perPerson = connection !== undefined;
  return (
    <li className="flex flex-col gap-4 p-4 sm:flex-row sm:p-5">
      <div className="flex min-w-0 flex-1 gap-3.5">
        <SourceMark source={{ id: source.connector, name, kind: connector?.kind ?? "", baseUrl: baseUrlOf(connector) }} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="font-medium">{name}</h3>
            <AccessTag access={source.access} />
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {[kind, perPerson ? "Uses your own account" : null, `via ${source.via.join(", ")}`].filter(Boolean).join(" · ")}
          </p>

          <Resources resources={source.resources} />

          {usedBy.length > 0 && (
            <p className="mt-3 text-xs text-muted-foreground">
              Used by{" "}
              {usedBy.slice(0, 3).map((t, i, shown) => (
                <span key={t.id}>
                  {i > 0 && (i === shown.length - 1 && usedBy.length === shown.length ? " and " : ", ")}
                  <a href={`/tools/${t.id}`} className="font-medium text-foreground underline-offset-4 hover:underline">
                    {t.name}
                  </a>
                </span>
              ))}
              {usedBy.length > 3 && ` and ${usedBy.length - 3} more`}
            </p>
          )}
        </div>
      </div>

      {perPerson && (
        <div className="shrink-0 sm:pl-4">
          {connection ? (
            <p className="flex items-center gap-1.5 text-sm text-muted-foreground" title={`Connected ${connection.connectedAt.toLocaleDateString()}`}>
              <Check className="size-4 text-emerald-500" />
              <span>
                Connected{connection.account ? <> as <span className="font-medium text-foreground">{connection.account}</span></> : null}
              </span>
            </p>
          ) : (
            <a
              href={`/connect/${source.connector}`}
              target="_blank"
              rel="noopener"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border bg-background px-3 text-xs font-medium transition-colors hover:bg-muted"
            >
              <Plug className="size-3.5" /> Connect {name}
            </a>
          )}
        </div>
      )}
    </li>
  );
}

function AccessTag({ access }: { access: SourceAccess["access"] }) {
  return access === "write" ? (
    <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/12 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-400">
      <PenLine className="size-3" /> Read &amp; write
    </span>
  ) : (
    <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">Read only</span>
  );
}

/** Tables with nothing to say share one line of chips; the rest get a line each, saying what's limited. */
function Resources({ resources }: { resources: ResourceAccess[] }) {
  const mixed = resources.some((x) => x.access !== resources[0]!.access);
  const notesFor = (r: ResourceAccess) => {
    const notes: ReactNode[] = [];
    // A table's own level only when the source mixes them; otherwise the tag above says it.
    if (mixed) notes.push(<span key="a">{r.access === "write" ? "Read & write" : "Read only"}</span>);
    if (r.rows)
      notes.push(
        <span key="r" className="inline-flex items-center gap-1">
          <Filter className="size-3" />
          Only rows where {r.rows.join(", or ")}
        </span>,
      );
    if (r.hidden.length)
      notes.push(
        <span key="h" className="inline-flex items-center gap-1">
          <EyeOff className="size-3" />
          {list(r.hidden)} hidden
        </span>,
      );
    if (r.partlyHidden.length)
      notes.push(
        <span key="p" className="inline-flex items-center gap-1">
          <EyeOff className="size-3" />
          {list(r.partlyHidden)} hidden on some rows
        </span>,
      );
    return notes;
  };
  const plain = resources.filter((r) => !notesFor(r).length);
  const noted = resources.filter((r) => notesFor(r).length);
  return (
    <ul className="mt-3 space-y-2">
      {plain.length > 0 && (
        <li className="flex flex-wrap gap-1.5">
          {plain.map((r) => (
            <Chip key={r.resource} resource={r.resource} />
          ))}
        </li>
      )}
      {noted.map((r) => (
        <li key={r.resource} className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <Chip resource={r.resource} />
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">{notesFor(r)}</span>
        </li>
      ))}
    </ul>
  );
}

function Chip({ resource }: { resource: string }) {
  return (
    <span className={cx("rounded-md border bg-muted/60 px-1.5 py-0.5 text-xs text-foreground", resource === "*" ? "font-medium" : "font-mono")}>
      {resource === "*" ? "Every table" : resource}
    </span>
  );
}

const list = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : xs[0]!);
