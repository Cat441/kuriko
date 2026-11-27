import type { ReactNode } from "react";
import { groupName, type AccessGroup, type Principal } from "@kuriko/access";
import type { Connector } from "@kuriko/db/client";
import { Database, Fingerprint, Lock, cx } from "@/components/ui.tsx";

// SSO groups on the left, access groups in the middle, data sources on the right, all from the
// install's policy. With someone picked ("view as"), only what their groups reach stays lit.

/** How much an access group lets its members do, for the colour of its lines. */
export type Level = "Read" | "Read and write" | "Limited";

export const LEVELS: { level: Level; stroke: string; dot: string }[] = [
  { level: "Read", stroke: "stroke-sky-500 dark:stroke-sky-400", dot: "bg-sky-500 dark:bg-sky-400" },
  { level: "Read and write", stroke: "stroke-emerald-500 dark:stroke-emerald-400", dot: "bg-emerald-500 dark:bg-emerald-400" },
  { level: "Limited", stroke: "stroke-amber-500 dark:stroke-amber-400", dot: "bg-amber-500 dark:bg-amber-400" },
];
const style = (l: Level) => LEVELS.find((x) => x.level === l)!;

/** Masked fields or row rules make a group Limited; otherwise its widest access. */
export function levelOf(g: AccessGroup): Level {
  if (g.grants.some((x) => x.mask?.length || x.rows)) return "Limited";
  return g.grants.some((x) => x.access === "write") ? "Read and write" : "Read";
}

const ROW = 60;
const y = (i: number, n: number, h: number) => ((i + 0.5) / n) * h;
const curve = (y1: number, y2: number) => `M0,${y1} C50,${y1} 50,${y2} 100,${y2}`;

export function GroupsFlow({ groups, connectors, as }: { groups: readonly AccessGroup[]; connectors: Connector[]; as: (Principal & { idpGroups: string[] }) | null }) {
  const sso = [...new Set(groups.flatMap((g) => g.idpGroups))];
  const sources = connectors.filter((c) => groups.some((g) => g.grants.some((x) => x.connector === c.id)));
  const h = Math.max(3, sso.length, groups.length, sources.length) * ROW;

  const openGroups = as ? new Set(as.groups.map((g) => g.id)) : null;
  const openSso = as ? new Set(sso.filter((x) => x === "*" || as.idpGroups.includes(x))) : null;
  const reach = as ? new Set(as.groups.flatMap((g) => g.grants.map((x) => x.connector))) : null;
  const on = (set: Set<string> | null, key: string) => !set || set.has(key);

  const ssoEdges = groups.flatMap((g, gi) => g.idpGroups.map((x) => ({ g, gi, si: sso.indexOf(x), lit: on(openGroups, g.id) && on(openSso, x) })));
  const dataEdges = groups.flatMap((g, gi) =>
    [...new Set(g.grants.map((x) => x.connector))].map((c) => ({ g, gi, ci: sources.findIndex((s) => s.id === c), lit: on(openGroups, g.id) })).filter((e) => e.ci >= 0),
  );

  return (
    <div className="min-w-0 rounded-xl border p-4">
      <div className="overflow-x-auto">
        <div className="grid min-w-[720px] grid-cols-[minmax(150px,1fr)_72px_minmax(190px,1.2fr)_72px_minmax(150px,1fr)]" style={{ height: h }}>
          <Column>
            {sso.map((x) => (
              <Node key={x} dim={!on(openSso, x)}>
                <Fingerprint className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate font-mono text-[11px]" title={groupName(x)}>
                  {groupName(x)}
                </span>
              </Node>
            ))}
          </Column>
          <Edges h={h} edges={ssoEdges.map((e) => ({ key: `${e.si}-${e.g.id}`, d: curve(y(e.si, sso.length, h), y(e.gi, groups.length, h)), level: levelOf(e.g), lit: e.lit }))} />
          <Column>
            {groups.map((g) => (
              <Node key={g.id} dim={!on(openGroups, g.id)} strong={!!openGroups?.has(g.id)}>
                <div className="min-w-0">
                  <p className="truncate font-mono text-xs font-medium">{g.name}</p>
                  <p className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span className={cx("size-1.5 rounded-full", style(levelOf(g)).dot)} /> {levelOf(g)}
                  </p>
                </div>
              </Node>
            ))}
          </Column>
          <Edges h={h} edges={dataEdges.map((e) => ({ key: `${e.g.id}-${e.ci}`, d: curve(y(e.gi, groups.length, h), y(e.ci, sources.length, h)), level: levelOf(e.g), lit: e.lit }))} />
          <Column>
            {sources.map((c) => {
              const locked = !on(reach, c.id);
              return (
                <Node key={c.id} dim={locked}>
                  <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted">
                    <Database className="size-3.5 text-muted-foreground" />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-xs font-medium">{c.name}</span>
                  {locked && <Lock className="size-3.5 shrink-0 text-muted-foreground" />}
                </Node>
              );
            })}
          </Column>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-t pt-3 text-xs text-muted-foreground">
        {LEVELS.map((l) => (
          <span key={l.level} className="flex items-center gap-1.5">
            <span className={cx("h-0.5 w-4 rounded-full", l.dot)} /> {l.level}
          </span>
        ))}
        <span className="sm:ml-auto">Limited: some fields masked, or only some rows</span>
      </div>
    </div>
  );
}

function Column({ children }: { children: ReactNode[] }) {
  return (
    <div className="flex flex-col">
      {children.map((child, i) => (
        <div key={i} className="flex flex-1 items-center">
          {child}
        </div>
      ))}
    </div>
  );
}

function Node({ children, dim, strong }: { children: ReactNode; dim?: boolean; strong?: boolean }) {
  return <div className={cx("flex w-full items-center gap-2 rounded-lg border bg-card px-2.5 py-2", dim && "opacity-30", strong && "border-foreground/40")}>{children}</div>;
}

function Edges({ h, edges }: { h: number; edges: { key: string; d: string; level: Level; lit: boolean }[] }) {
  return (
    <svg viewBox={`0 0 100 ${h}`} preserveAspectRatio="none" className="h-full w-full" fill="none" aria-hidden>
      {edges.map((e) => (
        <path key={e.key} d={e.d} className={style(e.level).stroke} strokeWidth={2} vectorEffect="non-scaling-stroke" opacity={e.lit ? 0.85 : 0.08} />
      ))}
    </svg>
  );
}
