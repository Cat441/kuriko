"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { STATUS_HINT, STATUS_LABEL, type ContributorRow, type FeedbackCounts, type FeedItem, type PersonRow, type Status, type TeamRow, type UsageView } from "@/lib/usage.ts";
import { Lock, cx } from "@/components/ui.tsx";

// A tool's Analytics page. It answers one question, is this tool useful, in a sentence first and then
// the evidence: who it reached, who came back, who did something with it. Live: it checks again
// every few seconds while it's on screen, and keeps what it shows while it does.

const POLL_MS = 10_000;

export function AnalyticsView({ toolId, toolName, initial }: { toolId: string; toolName: string; initial: UsageView | null }) {
  const [view, setView] = useState<UsageView | null>(initial);
  const [error, setError] = useState<string | null>(null);
  const now = useNow();

  useEffect(() => {
    let stopped = false;
    const load = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const res = await fetch(`/tools/${toolId}/analytics`, { cache: "no-store" });
        if (res.status === 401) return location.reload();
        if (!res.ok) throw new Error(res.status === 404 ? "Analytics aren't available for this tool." : `Couldn't load analytics (${res.status}).`);
        const next = (await res.json()) as UsageView;
        if (!stopped) (setView(next), setError(null));
      } catch (e) {
        if (!stopped) setError(e instanceof Error ? e.message : String(e));
      }
    };
    if (!initial) void load();
    const timer = setInterval(load, POLL_MS);
    document.addEventListener("visibilitychange", load);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, [toolId, initial]);

  return (
    <div className="mx-auto w-full max-w-5xl px-4 pb-24 sm:px-8">
      <header className="flex flex-wrap items-center justify-between gap-3 pt-8">
        <p className="text-sm text-muted-foreground">{toolName} · Analytics</p>
        {view && <LivePill view={view} />}
      </header>
      {error && !view && <p className="mt-10 text-sm text-muted-foreground">{error}</p>}
      {!view && !error && <Skeleton />}
      {view && (view.empty ? <Empty view={view} /> : <Usage view={view} now={now} />)}
      {view && <Privacy mode={view.mode} />}
    </div>
  );
}

// ---------------------------------------------------------------- the page

function Usage({ view, now }: { view: UsageView; now: number }) {
  return (
    <>
      <section className="kuriko-rise mt-8 max-w-3xl">
        <h1 className="text-2xl font-semibold tracking-tight text-pretty md:text-3xl">{view.headline}</h1>
        {view.summary && <p className="mt-2 text-base leading-7 text-pretty text-muted-foreground">{view.summary}</p>}
      </section>
      <Stats view={view} />
      <Trend view={view} />
      {/* Lately takes Teams' height beside it, and scrolls inside that. */}
      <div className="mt-6 grid gap-6 md:grid-cols-5">
        <Teams view={view} className="md:col-span-3" />
        {view.feed ? <Feed view={view} now={now} className="md:col-span-2" /> : <Releases view={view} className="md:col-span-2" />}
      </div>
      <Contributions view={view} />
      {view.people && <People view={view} now={now} />}
    </>
  );
}

function Empty({ view }: { view: UsageView }) {
  const points = [
    ["Who it reached", "of everyone who can open it, who has tried it, team by team"],
    ["Who comes back", "regulars, newcomers, and anyone drifting away"],
    ["What they put back", "changes made through it, requests and bug reports, as they happen"],
  ];
  return (
    <section className="kuriko-rise mt-8">
      <h1 className="text-2xl font-semibold tracking-tight text-pretty md:text-3xl">{view.headline}</h1>
      <p className="mt-2 max-w-2xl text-base leading-7 text-pretty text-muted-foreground">{view.summary}</p>
      <div className="relative mt-10 overflow-hidden rounded-xl border border-dashed p-6 sm:p-8">
        <div aria-hidden className="kuriko-dots absolute inset-0 [mask-image:radial-gradient(ellipse_at_top_right,black,transparent_70%)]" />
        <p className="relative text-sm font-medium">What you&apos;ll see here</p>
        <ul className="relative mt-4 grid gap-4 sm:grid-cols-3">
          {points.map(([title, body], k) => (
            <li key={title} className="kuriko-rise" style={{ ["--d" as string]: `${0.1 + k * 0.08}s` }}>
              <p className="text-sm font-medium">{title}</p>
              <p className="mt-1 text-sm leading-6 text-muted-foreground">{body}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function LivePill({ view }: { view: UsageView }) {
  const { count, people } = view.live;
  const label = count === 0 ? "Live" : `${count} here now`;
  return (
    <span className="flex items-center gap-2 text-xs text-muted-foreground" title={people.length ? people.map((p) => p.name).join(", ") : "Updates as people use it"}>
      <span className={cx("relative size-2 rounded-full", count ? "kuriko-live bg-emerald-500 text-emerald-500" : "bg-emerald-500/60")} aria-hidden />
      {people.length > 0 && (
        <span className="flex -space-x-1.5">
          {people.slice(0, 4).map((p) => (
            <Avatar key={p.email} name={p.name} size="xs" className="ring-2 ring-background" />
          ))}
        </span>
      )}
      <span aria-live="polite">{label}</span>
    </span>
  );
}

// ---------------------------------------------------------------- the four numbers

function Stats({ view }: { view: UsageView }) {
  const s = view.stats;
  const delta = s.week - s.lastWeek;
  const reach = view.audience ? s.reached / view.audience : 0;
  return (
    <section className="kuriko-rise mt-8 grid grid-cols-2 overflow-hidden rounded-xl border md:grid-cols-4" style={{ ["--d" as string]: "0.05s" }}>
      <Stat label="This week" value={<Num n={s.week} />} cell={0}>
        {s.lastWeek === 0 && s.week === 0 ? (
          "Nobody last week either"
        ) : (
          <>
            <span className={cx("font-medium", delta > 0 ? "text-emerald-600 dark:text-emerald-400" : delta < 0 ? "text-amber-600 dark:text-amber-400" : "")}>
              {delta > 0 ? `↑ ${delta}` : delta < 0 ? `↓ ${-delta}` : "Same"}
            </span>{" "}
            {delta === 0 ? "as last week" : "vs last week"}{s.weekMinutes >= 60 ? ` · ${hours(s.weekMinutes)}` : ""}
          </>
        )}
      </Stat>
      <Stat label="Regulars" value={<Num n={s.regulars} />} cell={1}>
        Used it 3 of the last 4 weeks
      </Stat>
      <Stat label="Reach" value={<><Num n={Math.round(reach * 100)} />%</>} cell={2}>
        <span className="flex items-center gap-2">
          <Meter share={reach} className="w-14" />
          {s.reached} of {view.audience} tried it
        </span>
      </Stat>
      <Stat label="Come back" value={s.returning ? <><Num n={Math.round(s.returning.share * 100)} />%</> : <span className="text-muted-foreground/60">–</span>} cell={3}>
        {s.returning ? `of ${s.returning.of} newcomers, after week one` : "Too early to tell"}
      </Stat>
    </section>
  );
}

function Stat({ label, value, children, cell }: { label: string; value: ReactNode; children: ReactNode; cell: number }) {
  return (
    <div className={cx("flex flex-col gap-1 p-4 sm:p-5", cell % 2 === 1 && "border-l", cell >= 2 && "border-t md:border-t-0", cell === 2 && "md:border-l")}>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-3xl font-semibold tracking-tight">{value}</p>
      <div className="text-xs text-muted-foreground">{children}</div>
    </div>
  );
}

// ---------------------------------------------------------------- over time

type Range = "30d" | "12w";

function Trend({ view }: { view: UsageView }) {
  const [range, setRange] = useState<Range>("30d");
  const [active, setActive] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const bars = range === "30d" ? view.daily.slice(-30) : view.weekly.slice(-12);
  const max = Math.max(1, ...bars.map((b) => b.people));
  const ticks = niceTicks(max);
  const top = ticks.at(-1)!;
  // Each release on the bar that covers its day.
  const releasesAt = (k: number) => {
    const end = bars[k]!.day;
    const start = range === "30d" ? end : shift(end, -6);
    return view.releases.filter((r) => r.day >= start && r.day <= end);
  };
  const label = (day: string) => (range === "30d" ? fmtDay(day, { weekday: "short", day: "numeric", month: "short" }) : `Week to ${fmtDay(day, { day: "numeric", month: "short" })}`);
  const shown = active ?? null;
  const nobody = bars.every((b) => b.people === 0);
  const other = range === "30d" ? view.weekly.slice(-12) : view.daily.slice(-30);
  const otherHas = other.some((b) => b.people > 0);

  return (
    <section className="kuriko-rise mt-6 rounded-xl border p-4 sm:p-6" style={{ ["--d" as string]: "0.1s" }}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-medium">People using it</h2>
          <div className="mt-1.5 flex items-center gap-4 text-xs text-muted-foreground">
            <span className="flex items-center gap-1.5"><span className="size-2 rounded-[2px] bg-chart-returning" /> Returning</span>
            <span className="flex items-center gap-1.5"><span className="size-2 rounded-[2px] bg-chart-first" /> First time</span>
            {view.releases.length > 0 && <span className="flex items-center gap-1.5"><span className="size-1.5 rounded-full bg-foreground/50" /> New version</span>}
          </div>
        </div>
        <Segmented value={range} onChange={(r) => (setRange(r), setActive(null))} options={[["30d", "30 days"], ["12w", "12 weeks"]]} />
      </div>

      <div
        className="relative mt-6 outline-none focus-visible:ring-3 focus-visible:ring-ring/40 rounded-md"
        tabIndex={0}
        role="group"
        aria-label={`People using ${range === "30d" ? "each day for 30 days" : "each week for 12 weeks"}. Use the arrow keys to read each ${range === "30d" ? "day" : "week"}.`}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight") setActive((a) => Math.min(bars.length - 1, (a ?? -1) + 1));
          else if (e.key === "ArrowLeft") setActive((a) => Math.max(0, (a ?? bars.length) - 1));
          else if (e.key === "Escape") setActive(null);
          else return;
          e.preventDefault();
        }}
        onBlur={() => setActive(null)}
        onPointerLeave={() => setActive(null)}
      >
        <div className="flex h-44 gap-3">
          {/* The axis: a few round numbers, hairlines behind the bars. */}
          <div className="relative w-6 shrink-0 text-right text-[11px] text-muted-foreground tabular-nums">
            {ticks.map((t) => (
              <span key={t} className="absolute right-0 leading-none" style={{ bottom: `${(t / top) * 100}%`, transform: "translateY(50%)" }}>{t}</span>
            ))}
          </div>
          <div className="relative flex-1">
            {ticks.map((t) => (
              <div key={t} aria-hidden className="absolute inset-x-0 h-px bg-border" style={{ bottom: `${(t / top) * 100}%` }} />
            ))}
            <div className="absolute inset-0 flex items-end">
              {bars.map((b, k) => {
                const returning = b.people - b.first;
                const rel = releasesAt(k);
                return (
                  <div
                    key={b.day}
                    className="relative flex h-full flex-1 cursor-default items-end justify-center"
                    onPointerEnter={() => setActive(k)}
                  >
                    {rel.length > 0 && (
                      <>
                        <span aria-hidden className="absolute inset-y-0 left-1/2 w-px bg-foreground/10" />
                        <span aria-hidden className="absolute -top-1 left-1/2 size-1.5 -translate-x-1/2 rounded-full bg-foreground/50 ring-2 ring-background" />
                      </>
                    )}
                    <div
                      className={cx("relative flex w-[62%] max-w-6 flex-col gap-[2px] transition-[height,opacity] duration-500", shown !== null && shown !== k && "opacity-45")}
                      style={{ height: `${(b.people / top) * 100}%` }}
                    >
                      {b.first > 0 && <div className="min-h-[2px] rounded-t-[4px] bg-chart-first" style={{ flexGrow: b.first }} />}
                      {returning > 0 && <div className={cx("min-h-[2px] bg-chart-returning", b.first === 0 && "rounded-t-[4px]")} style={{ flexGrow: returning }} />}
                    </div>
                  </div>
                );
              })}
            </div>
            {nobody && (
              <div className="absolute inset-0 flex items-center justify-center">
                <div className="rounded-lg border bg-background/90 px-4 py-3 text-center shadow-xs backdrop-blur-sm">
                  <p className="text-sm font-medium">Nobody used it in the last {range === "30d" ? "30 days" : "12 weeks"}</p>
                  {otherHas && range === "30d" && (
                    <button type="button" onClick={() => setRange("12w")} className="mt-1 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
                      See the last 12 weeks
                    </button>
                  )}
                </div>
              </div>
            )}
            {!nobody && shown !== null && bars[shown] && (
              <Tooltip x={(shown + 0.5) / bars.length}>
                <p className="text-[11px] text-muted-foreground">{label(bars[shown].day)}</p>
                <p className="mt-1 text-sm font-semibold">{bars[shown].people === 0 ? "Nobody" : `${bars[shown].people} ${bars[shown].people === 1 ? "person" : "people"}`}</p>
                {bars[shown].people > 0 && (
                  <div className="mt-1 space-y-0.5 text-xs">
                    <TooltipRow color="bg-chart-returning" value={bars[shown].people - bars[shown].first} label="returning" />
                    <TooltipRow color="bg-chart-first" value={bars[shown].first} label="first time" />
                  </div>
                )}
                {releasesAt(shown).map((r) => (
                  <p key={r.at} className="mt-1.5 max-w-52 border-t pt-1.5 text-xs text-muted-foreground">
                    {r.rollback ? "↩ " : "● "}<span className="text-foreground">{r.label}</span>
                  </p>
                ))}
              </Tooltip>
            )}
          </div>
        </div>
        <div className="mt-2 flex justify-between pl-9 text-[11px] text-muted-foreground">
          <span>{fmtDay(bars[0]!.day, { day: "numeric", month: "short" })}</span>
          <span>{fmtDay(bars[Math.floor(bars.length / 2)]!.day, { day: "numeric", month: "short" })}</span>
          <span>{range === "30d" ? "Today" : "This week"}</span>
        </div>
      </div>

      <button type="button" onClick={() => setTable((t) => !t)} className="mt-4 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
        {table ? "Hide the numbers" : "Show as a table"}
      </button>
      {table && (
        <div className="mt-3 max-h-64 overflow-auto rounded-md border">
          <table className="w-full text-xs tabular-nums">
            <thead className="sticky top-0 bg-muted/60 text-left text-muted-foreground">
              <tr><th className="px-3 py-2 font-medium">{range === "30d" ? "Day" : "Week to"}</th><th className="px-3 py-2 font-medium">People</th><th className="px-3 py-2 font-medium">First time</th></tr>
            </thead>
            <tbody>
              {[...bars].reverse().map((b) => (
                <tr key={b.day} className="border-t"><td className="px-3 py-1.5">{fmtDay(b.day, { weekday: "short", day: "numeric", month: "short" })}</td><td className="px-3 py-1.5">{b.people}</td><td className="px-3 py-1.5">{b.first}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Tooltip({ x, children }: { x: number; children: ReactNode }) {
  // Kept inside the chart: flips to the left of the bar past the middle.
  const right = x > 0.6;
  return (
    <div
      role="status"
      className="pointer-events-none absolute top-2 z-10 min-w-36 rounded-lg border bg-background/95 px-3 py-2 shadow-sm backdrop-blur"
      style={right ? { right: `${(1 - x) * 100 + 2}%` } : { left: `${x * 100 + 2}%` }}
    >
      {children}
    </div>
  );
}

function TooltipRow({ color, value, label }: { color: string; value: number; label: string }) {
  return (
    <p className="flex items-center gap-2">
      <span className={cx("h-0.5 w-2.5 rounded-full", color)} />
      <span className="font-medium tabular-nums">{value}</span>
      <span className="text-muted-foreground">{label}</span>
    </p>
  );
}

// ---------------------------------------------------------------- teams

function Teams({ view, className }: { view: UsageView; className?: string }) {
  const teams = view.teams;
  return (
    <section className={cx("kuriko-rise rounded-xl border p-4 sm:p-6", className)} style={{ ["--d" as string]: "0.15s" }}>
      <h2 className="text-sm font-medium">Teams</h2>
      <p className="mt-1 text-xs text-muted-foreground">Who in each team used it in the last 4 weeks</p>
      {teams.length === 0 ? (
        <EmptyNote className="mt-5" title={view.hiddenTeams ? "No teams to show" : "No teams yet"}>
          {view.hiddenTeams ? "Its teams are too small to show without pointing at someone." : "Teams come from the groups in policy.yaml's access. Nobody who can open it is in one yet."}
        </EmptyNote>
      ) : (
        <ul className="mt-5 space-y-4">
          {teams.slice(0, 8).map((t) => (
            <TeamItem key={t.name} t={t} />
          ))}
        </ul>
      )}
      {teams.length > 8 && <p className="mt-4 text-xs text-muted-foreground">And {teams.length - 8} more</p>}
      {view.hiddenTeams > 0 && teams.length > 0 && (
        <p className="mt-4 text-xs text-muted-foreground">{view.hiddenTeams} smaller {view.hiddenTeams === 1 ? "team isn't" : "teams aren't"} shown, so nobody can be picked out.</p>
      )}
    </section>
  );
}

function TeamItem({ t }: { t: TeamRow }) {
  const share = t.members ? t.active / t.members : 0;
  const change = t.week - t.lastWeek;
  return (
    <li>
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="truncate font-medium">{t.name}</span>
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {t.active} of {t.members}
          {change !== 0 && (
            <span className={cx("ml-2", change > 0 ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400")} title={`${t.week} this week, ${t.lastWeek} last week`}>
              {change > 0 ? "↑" : "↓"} {Math.abs(change)} this week
            </span>
          )}
        </span>
      </div>
      <Meter share={share} className="mt-2" />
    </li>
  );
}

// ---------------------------------------------------------------- what's happening

function Feed({ view, now, className }: { view: UsageView; now: number; className?: string }) {
  const name = (e: string) => view.names[e] ?? e.split("@")[0];
  const feed = view.feed!;
  const box = useRef<HTMLDivElement>(null);
  // Which edges have more to scroll to, so only those fade.
  const [more, setMore] = useState({ above: false, below: false });
  const measure = () => {
    const el = box.current;
    if (el) setMore({ above: el.scrollTop > 2, below: el.scrollTop + el.clientHeight < el.scrollHeight - 2 });
  };
  useEffect(() => {
    measure();
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [feed]);
  const fade = `linear-gradient(to bottom, ${more.above ? "transparent, black 2rem" : "black"}, ${more.below ? "black calc(100% - 3rem), transparent" : "black"})`;
  return (
    <section className={cx("kuriko-rise flex flex-col rounded-xl border p-4 sm:p-6", className)} style={{ ["--d" as string]: "0.2s" }}>
      <h2 className="text-sm font-medium">Lately</h2>
      <p className="mt-1 text-xs text-muted-foreground">The last two weeks, as it happens</p>
      {feed.length === 0 ? (
        <EmptyNote className="mt-4 flex-1" title="Quiet for two weeks">
          People starting to use it, records added, new versions and requests show here as they happen.
        </EmptyNote>
      ) : (
        <div className="relative mt-4 md:min-h-56 md:flex-1">
        <div
          ref={box}
          onScroll={measure}
          tabIndex={more.above || more.below ? 0 : -1}
          aria-label="What happened lately"
          className="-mx-2 max-h-[19rem] overflow-y-auto overscroll-contain rounded-md px-2 pt-1 pb-2 [scrollbar-width:thin] focus-visible:outline-2 focus-visible:outline-ring md:absolute md:inset-0 md:max-h-none"
          style={{ maskImage: fade, WebkitMaskImage: fade }}
        >
          <ol className="relative space-y-4">
            <span aria-hidden className="absolute top-2 bottom-2 left-[11px] w-px bg-border" />
            {feed.map((f) => (
              <li key={`${f.kind}-${f.email}-${f.at}`} className="kuriko-rise relative flex gap-3 text-sm">
                <FeedDot f={f} />
                <div className="min-w-0 flex-1">
                  <p className="leading-6 text-pretty"><span className="font-medium">{name(f.email)}</span> <span className="text-muted-foreground">{feedText(f)}</span></p>
                  <p className="text-xs text-muted-foreground/80">{ago(f.at, now)}</p>
                </div>
              </li>
            ))}
          </ol>
        </div>
        </div>
      )}
    </section>
  );
}

function FeedDot({ f }: { f: FeedItem }) {
  const tone =
    f.kind === "joined" ? "bg-chart-first" : f.kind === "added" ? "bg-chart-returning" : f.kind === "release" ? "bg-foreground/60" : f.issue === "bug" ? "bg-red-500" : "bg-amber-500";
  return (
    <span className="relative z-10 flex size-6 shrink-0 items-center justify-center rounded-full bg-background">
      <span className={cx("size-2 rounded-full ring-4 ring-background", tone)} />
    </span>
  );
}

function feedText(f: FeedItem): ReactNode {
  switch (f.kind) {
    case "joined":
      return "started using it";
    case "added":
      return <>added {f.count === 1 ? "a record" : `${f.count} records`} to <span className="font-mono text-xs text-foreground">{f.collection}</span></>;
    case "release":
      return f.rollback ? <>rolled back: <span className="text-foreground">{f.label}</span></> : <>published <span className="text-foreground">“{f.label}”</span></>;
    case "issue":
      return f.issue === "bug" ? <>reported <span className="text-foreground">“{f.title}”</span></> : <>asked for <span className="text-foreground">“{f.title}”</span></>;
  }
}

function Releases({ view, className }: { view: UsageView; className?: string }) {
  const recent = [...view.releases].reverse().slice(0, 6);
  return (
    <section className={cx("kuriko-rise flex flex-col rounded-xl border p-4 sm:p-6", className)} style={{ ["--d" as string]: "0.2s" }}>
      <h2 className="text-sm font-medium">New versions</h2>
      <p className="mt-1 text-xs text-muted-foreground">The last 90 days</p>
      {recent.length === 0 ? (
        <EmptyNote className="mt-4 flex-1" title="No new versions lately">
          When its owner publishes a new version, it shows here and on the chart.
        </EmptyNote>
      ) : (
        <ol className="mt-5 space-y-3">
          {recent.map((r) => (
            <li key={r.at} className="flex items-baseline justify-between gap-3 text-sm">
              <span className="truncate">{r.label}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{fmtDay(r.day, { day: "numeric", month: "short" })}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- what people put back

const TOP_SHOWN = 5;
const totalFeedback = (f: FeedbackCounts) => f.requests + f.bugs + f.comments + f.votes;
const feedbackWords = (f: FeedbackCounts) =>
  [
    f.requests && `${f.requests} ${f.requests === 1 ? "request" : "requests"}`,
    f.bugs && `${f.bugs} ${f.bugs === 1 ? "bug" : "bugs"}`,
    f.comments && `${f.comments} ${f.comments === 1 ? "comment" : "comments"}`,
    f.votes && `${f.votes} ${f.votes === 1 ? "vote" : "votes"}`,
  ].filter(Boolean).join(" · ");

function Contributions({ view }: { view: UsageView }) {
  const c = view.contributions;
  const people = view.mode === "people";
  const [all, setAll] = useState(false);
  const top = all ? c.top : c.top.slice(0, TOP_SHOWN);
  const most = Math.max(1, ...c.top.map((t) => t.changes));
  const given = totalFeedback(c.feedback);
  const nothing = !c.changes && !given && !c.changesBefore && !c.feedbackBefore;
  if (nothing) {
    return (
      <section className="kuriko-rise mt-6 rounded-xl border p-4 sm:p-6" style={{ ["--d" as string]: "0.22s" }}>
        <h2 className="text-sm font-medium">Contributions</h2>
        <p className="mt-1 text-xs text-muted-foreground">What people put back: changes made through it, and feedback that makes it better</p>
        <EmptyNote className="mt-5" title={c.active ? "Read, not changed" : "Nothing put back yet"}>
          {c.active
            ? "People use it to look things up. When someone adds or changes something through it, or asks for something, it shows here."
            : "When someone adds or changes something through it, or asks for something, it shows here."}
        </EmptyNote>
      </section>
    );
  }
  return (
    <section className="kuriko-rise mt-6 overflow-hidden rounded-xl border" style={{ ["--d" as string]: "0.22s" }}>
      <div className="p-4 sm:px-6 sm:pt-6">
        <h2 className="text-sm font-medium">Contributions</h2>
        <p className="mt-1 text-xs text-muted-foreground">What people put back in the last 30 days: changes made through it, and feedback that makes it better</p>
        <p className="mt-4 max-w-2xl text-sm leading-6 text-pretty">{c.summary}</p>
      </div>
      <div className="border-t">
        <dl className={cx("grid grid-cols-3 divide-x", top.length > 0 && "border-b")}>
          <Figure label="Changes made" value={<Num n={c.changes} />}>
            <Versus now={c.changes} before={c.changesBefore} />
          </Figure>
          <Figure label="Contributors" value={<><Num n={c.contributors} /><span className="ml-1 text-base font-normal text-muted-foreground">of {c.active}</span></>}>
            <span className="flex items-center gap-2">
              <Meter share={c.active ? c.contributors / c.active : 0} className="w-14" />
              <span className="hidden sm:inline">of those who used it</span>
            </span>
          </Figure>
          <Figure label="Feedback" value={<Num n={given} />}>
            {given ? feedbackWords(c.feedback) : c.feedbackBefore ? `${c.feedbackBefore} the 30 days before` : "No requests or bugs yet"}
          </Figure>
        </dl>
        {top.length > 0 && (
        <div className="p-4 sm:p-6">
          <h3 className="text-xs text-muted-foreground">{people ? "Who puts the most back" : "By team"}</h3>
            <ul className="mt-4 space-y-4">
              {top.map((t) => (
                <ContributorItem key={t.key} t={t} share={t.changes / most} person={people} />
              ))}
            </ul>
          {c.top.length > TOP_SHOWN && (
            <button type="button" onClick={() => setAll((a) => !a)} className="mt-4 text-xs font-medium text-muted-foreground hover:text-foreground">
              {all ? "Show fewer" : `Show all ${c.top.length}`}
            </button>
          )}
        </div>
        )}
      </div>
    </section>
  );
}

function Figure({ label, value, children }: { label: string; value: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 p-4 sm:px-6 sm:py-5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-2xl font-semibold tracking-tight">{value}</dd>
      <dd className="truncate text-xs text-muted-foreground">{children}</dd>
    </div>
  );
}

function Versus({ now, before }: { now: number; before: number }) {
  if (!now && !before) return <>None yet</>;
  if (!before) return <>None the 30 days before</>;
  const change = Math.round(((now - before) / before) * 100);
  if (change === 0) return <>Same as the 30 days before</>;
  return (
    <>
      <span className={cx("font-medium", change > 0 ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400")}>
        {change > 0 ? "↑" : "↓"} {Math.abs(change)}%
      </span>{" "}
      vs the 30 days before
    </>
  );
}

function ContributorItem({ t, share, person }: { t: ContributorRow; share: number; person: boolean }) {
  const words = feedbackWords(t.feedback);
  return (
    <li className="flex items-center gap-3">
      {person && <Avatar name={t.name} />}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-3 text-sm">
          <span className="truncate font-medium">{t.name}</span>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {t.changes ? `${t.changes} ${t.changes === 1 ? "change" : "changes"}` : "No changes"}
          </span>
        </div>
        <Meter share={share} className="mt-1.5" />
        {(words || t.members) && (
          <p className="mt-1.5 truncate text-xs text-muted-foreground">
            {[t.members && `${t.contributors} of ${t.members} people`, words].filter(Boolean).join(" · ")}
          </p>
        )}
      </div>
    </li>
  );
}

// ---------------------------------------------------------------- people

const STATUS_ORDER: Status[] = ["regular", "new", "occasional", "fading", "tried", "never"];
const STATUS_STYLE: Record<Status, string> = {
  regular: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  new: "bg-chart-first/12 text-orange-700 dark:text-orange-300",
  occasional: "bg-muted text-foreground/80",
  fading: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
  tried: "bg-muted text-muted-foreground",
  never: "border border-dashed text-muted-foreground",
};
const PAGE = 8;

function People({ view, now }: { view: UsageView; now: number }) {
  const [filter, setFilter] = useState<Status | "all">("all");
  const [all, setAll] = useState(false);
  const people = view.people!;
  const counts = useMemo(() => Object.fromEntries(STATUS_ORDER.map((s) => [s, people.filter((p) => p.status === s).length])) as Record<Status, number>, [people]);
  const shown = filter === "all" ? people : people.filter((p) => p.status === filter);
  const visible = all ? shown : shown.slice(0, PAGE);

  return (
    <section className="kuriko-rise mt-6 overflow-hidden rounded-xl border" style={{ ["--d" as string]: "0.25s" }}>
      <div className="flex flex-wrap items-end justify-between gap-3 p-4 sm:px-6 sm:pt-6">
        <div>
          <h2 className="text-sm font-medium">People</h2>
          <p className="mt-1 text-xs text-muted-foreground">Everyone who can open it, and anyone who used it lately</p>
        </div>
        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Show">
          <Chip active={filter === "all"} onClick={() => (setFilter("all"), setAll(false))} label="Everyone" count={people.length} />
          {STATUS_ORDER.filter((s) => counts[s] > 0).map((s) => (
            <Chip key={s} active={filter === s} onClick={() => (setFilter(s), setAll(false))} label={STATUS_LABEL[s]} count={counts[s]} title={STATUS_HINT[s]} />
          ))}
        </div>
      </div>

      {view.wantsIn && view.wantsIn.length > 0 && <WantsIn wants={view.wantsIn} now={now} />}

      <div className="hidden border-y bg-muted/30 px-6 py-2 text-[11px] font-medium text-muted-foreground sm:grid sm:grid-cols-[minmax(0,1fr)_7rem_15rem_7rem] sm:gap-4">
        <span>Person</span><span>Status</span><span>Last 4 weeks</span><span className="text-right">Last seen</span>
      </div>
      <ul className="divide-y sm:divide-y-0">
        {visible.map((p) => (
          <PersonItem key={p.email} p={p} now={now} />
        ))}
      </ul>
      {shown.length > PAGE && (
        <div className="border-t px-6 py-3">
          <button type="button" onClick={() => setAll((a) => !a)} className="text-xs font-medium text-muted-foreground hover:text-foreground">
            {all ? "Show fewer" : `Show all ${shown.length}`}
          </button>
        </div>
      )}
    </section>
  );
}

function PersonItem({ p, now }: { p: PersonRow; now: number }) {
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 px-4 py-3 transition-colors hover:bg-muted/30 sm:grid-cols-[minmax(0,1fr)_7rem_15rem_7rem] sm:px-6">
      <div className="flex min-w-0 items-center gap-3">
        <span className="relative">
          <Avatar name={p.name} />
          {p.here && <span className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full bg-emerald-500 ring-2 ring-background" title="Here now" />}
        </span>
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{p.name}</p>
          <p className="truncate text-xs text-muted-foreground">
            {[p.teams.join(", "), p.actions30 > 0 && `${p.actions30} ${p.actions30 === 1 ? "change" : "changes"} this month`].filter(Boolean).join(" · ") || p.email}
          </p>
        </div>
      </div>
      <span className="justify-self-end sm:justify-self-start">
        <span title={STATUS_HINT[p.status]} className={cx("inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium", STATUS_STYLE[p.status])}>{STATUS_LABEL[p.status]}</span>
      </span>
      <Strip strip={p.strip} className="hidden sm:flex" />
      <span className="hidden text-right text-xs text-muted-foreground sm:block">
        {p.here ? <span className="font-medium text-emerald-600 dark:text-emerald-400">Here now</span> : p.lastSeen ? ago(p.lastSeen, now) : "–"}
      </span>
    </li>
  );
}

/** 28 days, one square each: how long they had it open that day. */
function Strip({ strip, className }: { strip: number[]; className?: string }) {
  const days = strip.filter((x) => x > 0).length;
  return (
    <span className={cx("items-center gap-[3px]", className)} role="img" aria-label={`Used on ${days} of the last 28 days`} title={`Used on ${days} of the last 28 days`}>
      {strip.map((x, k) => (
        <span
          key={k}
          className={cx("h-3.5 w-1.5 rounded-[2px]", x === 0 ? "bg-muted" : "bg-chart-returning", k % 7 === 6 && k < 27 && "mr-[3px]")}
          style={x ? { opacity: [0, 0.35, 0.65, 1][x] } : undefined}
        />
      ))}
    </span>
  );
}

function WantsIn({ wants, now }: { wants: NonNullable<UsageView["wantsIn"]>; now: number }) {
  const names = wants.slice(0, 3).map((w) => w.name);
  const more = wants.length - names.length;
  return (
    <div className="mx-4 mb-4 flex items-start gap-3 rounded-lg bg-amber-500/8 px-4 py-3 text-sm sm:mx-6">
      <span className="mt-1.5 size-2 shrink-0 rounded-full bg-amber-500" aria-hidden />
      <p className="leading-6 text-pretty">
        <span className="font-medium">{list(names)}{more > 0 ? ` and ${more} more` : ""}</span>{" "}
        <span className="text-muted-foreground">
          tried to open it ({ago(wants[0]!.at, now)}) but can&apos;t: it isn&apos;t shared with them, or their team can&apos;t see its data.
        </span>
      </p>
    </div>
  );
}

// ---------------------------------------------------------------- small pieces

function Privacy({ mode }: { mode: UsageView["mode"] }) {
  return (
    <p className="mt-10 flex items-start gap-2 text-xs leading-5 text-muted-foreground">
      <Lock className="mt-0.5 size-3.5 shrink-0" />
      <span>
        Kuriko counts opens, time with the tool on screen, and changes made through it. Never what anyone sees or types.{" "}
        {mode === "people" ? "Only the tool's owners and Kuriko admins see people; everyone else sees teams." : "Everyone sees teams, not people."}
      </span>
    </p>
  );
}

function Skeleton() {
  return (
    <div className="mt-8 animate-pulse">
      <div className="h-8 w-2/3 rounded-md bg-muted/60" />
      <div className="mt-3 h-4 w-1/2 rounded-md bg-muted/40" />
      <div className="mt-8 h-28 rounded-xl bg-muted/30" />
      <div className="mt-6 h-64 rounded-xl bg-muted/30" />
    </div>
  );
}

/** What an empty part of the page will show, so it reads as "not yet", not "broken". */
function EmptyNote({ title, children, className }: { title: string; children?: ReactNode; className?: string }) {
  return (
    <div className={cx("flex flex-col items-center justify-center rounded-lg border border-dashed px-6 py-8 text-center", className)}>
      <p className="text-sm font-medium">{title}</p>
      {children && <p className="mt-1 max-w-sm text-xs leading-5 text-pretty text-muted-foreground">{children}</p>}
    </div>
  );
}

function Chip({ active, onClick, label, count, title }: { active: boolean; onClick: () => void; label: string; count: number; title?: string }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      title={title}
      onClick={onClick}
      className={cx("flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors", active ? "border-foreground/20 bg-foreground text-background" : "text-muted-foreground hover:bg-muted hover:text-foreground")}
    >
      {label} <span className={cx("tabular-nums", active ? "text-background/70" : "text-muted-foreground/70")}>{count}</span>
    </button>
  );
}

function Segmented<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: [T, string][] }) {
  return (
    <div className="flex rounded-lg bg-muted p-0.5 text-xs" role="tablist">
      {options.map(([v, label]) => (
        <button
          key={v}
          type="button"
          role="tab"
          aria-selected={value === v}
          onClick={() => onChange(v)}
          className={cx("rounded-md px-2.5 py-1 font-medium transition-colors", value === v ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground")}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function Meter({ share, className }: { share: number; className?: string }) {
  return (
    <span className={cx("block h-1.5 overflow-hidden rounded-full bg-chart-returning/15", className)} aria-hidden>
      <span className="block h-full rounded-full bg-chart-returning transition-[width] duration-700" style={{ width: `${Math.max(0, Math.min(1, share)) * 100}%` }} />
    </span>
  );
}

function Avatar({ name, size = "sm", className }: { name: string; size?: "xs" | "sm"; className?: string }) {
  const initials = name.split(/[\s@._-]+/).filter(Boolean).slice(0, size === "xs" ? 1 : 2).map((w) => w[0]!.toUpperCase()).join("");
  return (
    <span aria-hidden className={cx("flex shrink-0 items-center justify-center rounded-full bg-muted font-semibold text-foreground", size === "xs" ? "size-6 text-[10px]" : "size-8 text-[11px]", className)}>
      {initials}
    </span>
  );
}

/** A number that eases to its new value when it changes, so live updates are noticed, not jarring. */
function Num({ n }: { n: number }) {
  const [shown, setShown] = useState(n);
  const from = useRef(n);
  useEffect(() => {
    const start = from.current;
    if (start === n) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return void ((from.current = n), setShown(n));
    const t0 = performance.now();
    let raf = 0;
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / 600);
      const v = Math.round(start + (n - start) * (1 - Math.pow(1 - k, 3)));
      setShown(v);
      if (k < 1) raf = requestAnimationFrame(step);
      else from.current = n;
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [n]);
  return <>{shown.toLocaleString()}</>;
}

/** Re-renders every 30s so "2 minutes ago" stays true. */
function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** 0 and up to four round steps that reach past the top bar. */
function niceTicks(max: number): number[] {
  const steps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000];
  const step = steps.find((s) => max / s <= 4) ?? Math.ceil(max / 4);
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, k) => k * step);
}

const shift = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const fmtDay = (day: string, o: Intl.DateTimeFormatOptions) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { ...o, timeZone: "UTC" });
const hours = (minutes: number) => (minutes < 600 ? `${Math.round(minutes / 6) / 10} hours` : `${Math.round(minutes / 60)} hours`);
const list = (names: string[]) => (names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

function ago(iso: string, now: number) {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d === 1) return "yesterday";
  return d < 30 ? `${d} days ago` : new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}
