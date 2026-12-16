"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { DeployRow, ToolView } from "@/lib/tool-page.ts";
import { ago } from "@/lib/ago.ts";
import { shareSummary } from "./share-panel.tsx";
import { buttonClass, cx } from "@/components/ui.tsx";

/** The newest version that's newer than what's live: the one waiting for someone to look at it. */
export function newerPreview(view: ToolView): DeployRow | null {
  const live = view.deploys.find((d) => d.live);
  const newest = view.deploys.find((d) => d.state === "ready");
  if (!newest || newest.live) return null;
  return !live || Date.parse(newest.createdAt) > Date.parse(live.createdAt) ? newest : null;
}

const MOVING: DeployRow["state"][] = ["uploading", "building", "deploying"];

const COLOR = { building: "#eab308", preview: "#f97316", review: "#8b5cf6", live: "#10b981", shared: "#2f5bff", feedback: "#0ea5e9", refused: "#ef4444" } as const;

/** Where a station is: passed (lit), the one that wants someone now (lit, ringed), or still ahead. */
type State = "ahead" | "passed" | "here";

interface Station {
  key: string;
  label: string;
  color: string;
  state: State;
  pulse?: boolean;
  /** A short state, on the line under the name (Ready, Waiting for an admin). */
  status?: string | null;
  when?: string | null;
  detail?: ReactNode;
  actions?: ReactNode;
}

/**
 * A tool's line, like a tube map: Building, Preview, an admin's Review when publishing waits for
 * one, Live and Shared, with Feedback joining at Preview (requests are where new versions start).
 */
export function Lifecycle(props: {
  view: ToolView;
  now: number;
  busy: string | null;
  onPreview: (deploy: string) => void;
  onPublish: (deploy: string) => void;
  onFeedback: () => void;
  /** The tool's share button (its owner's or an admin's), or null. */
  share: ReactNode;
}) {
  const { view, now } = props;
  const moving = view.deploys.find((d) => MOVING.includes(d.state));
  const waiting = newerPreview(view);
  const live = view.live ? view.deploys.find((d) => d.id === view.live!.deploy) : null;
  const shared = shareSummary(view.sharing);
  const withAnyone = shared !== "Only me";
  const review = view.review && view.review.kind !== "share" ? view.review : null;
  const pending = review?.status === "pending";
  // Publishing changes what people open: it asks once more, and forgets after a few seconds.
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!asking) return;
    const t = setTimeout(() => setAsking(false), 6000);
    return () => clearTimeout(t);
  }, [asking]);

  const stations: Station[] = [
    {
      key: "building",
      label: "Building",
      color: COLOR.building,
      state: moving ? "here" : view.deploys.some((d) => d.state === "ready") ? "passed" : "ahead",
      pulse: !!moving,
      status: moving ? (moving.state === "uploading" ? "Uploading" : moving.state === "deploying" ? "Starting" : "Building") : null,
      when: moving ? ago(moving.createdAt, now) : null,
      detail: moving ? (moving.message ?? "A new version is on its way.") : <span className="text-muted-foreground">Nothing building. New versions from Claude build here first.</span>,
    },
    {
      key: "preview",
      label: "Preview",
      color: COLOR.preview,
      state: waiting && !pending ? "here" : waiting || live ? "passed" : "ahead",
      status: waiting ? "Ready" : null,
      when: waiting ? ago(waiting.createdAt, now) : null,
      detail: waiting ? (
        <>
          {waiting.message ?? "A new version, not live yet."}
          {waiting.fixes.length > 0 && (
            <span className="mt-1.5 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
              fixes
              {waiting.fixes.map((n) => (
                <a key={n} href={`/tools/${view.id}?view=feedback&issue=${n}`} className="rounded-sm bg-muted px-1 font-medium text-foreground hover:underline">
                  #{n}
                </a>
              ))}
            </span>
          )}
        </>
      ) : (
        <span className="text-muted-foreground">Nothing new. Ask Claude for a change; it lands here first.</span>
      ),
      actions:
        waiting &&
        !pending &&
        (asking ? (
          <>
            <button type="button" onClick={() => (setAsking(false), props.onPublish(waiting.id))} className={buttonClass("primary", "sm")}>
              {view.reviewsApply ? "Yes, ask an admin" : live ? "Yes, make it live" : "Yes, publish"}
            </button>
            <button type="button" onClick={() => setAsking(false)} className={buttonClass("ghost", "sm")}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <button type="button" onClick={() => props.onPreview(waiting.id)} className={buttonClass("outline", "sm")}>
              Preview
            </button>
            <button type="button" disabled={!!props.busy} onClick={() => setAsking(true)} className={buttonClass("primary", "sm")}>
              {props.busy === `publish:${waiting.id}` ? "Publishing…" : view.reviewsApply ? "Ask to publish" : live ? "Make live" : "Publish"}
            </button>
          </>
        )),
    },
    ...(view.reviewsApply || review
      ? [
          {
            key: "review",
            label: "Review",
            color: review?.status === "rejected" ? COLOR.refused : COLOR.review,
            state: (pending || review?.status === "rejected" ? "here" : live ? "passed" : "ahead") as State,
            status: pending ? "Waiting" : review?.status === "rejected" ? "Turned down" : null,
            when: review ? ago(review.at, now) : null,
            detail: pending ? (
              "A Kuriko admin approves it before everyone gets it."
            ) : review?.status === "rejected" ? (
              review.note ? `“${review.note}”` : `By ${review.by.split("@")[0]}`
            ) : (
              <span className="text-muted-foreground">Publishing waits for a Kuriko admin here, because everyone gets it.</span>
            ),
          } satisfies Station,
        ]
      : []),
    {
      key: "live",
      label: "Live",
      color: COLOR.live,
      state: live ? "passed" : "ahead",
      when: view.live ? `${view.live.kind === "rollback" ? "Rolled back" : "Published"} ${ago(view.live.at, now)}` : null,
      detail: live ? (live.message ?? "What people open") : <span className="text-muted-foreground">Not published yet</span>,
      actions: live && (
        <button type="button" onClick={() => props.onPreview(live.id)} className={buttonClass("outline", "sm")}>
          Open
        </button>
      ),
    },
    {
      key: "shared",
      label: "Shared",
      color: COLOR.shared,
      state: live && withAnyone ? "passed" : "ahead",
      detail: withAnyone ? (
        <>
          With <span className="font-medium">{shared === "Everyone" ? "everyone" : shared}</span>
        </>
      ) : (
        <span className="text-muted-foreground">{view.canShare ? "Only you" : "Shared by its owner"}</span>
      ),
      actions: props.share,
    },
  ];

  const fixing = waiting?.fixes ?? [];
  const liveAt = stations.findIndex((s) => s.key === "live");
  // The one thing that wants doing now, kept in sight; everything else is a hover away.
  const next = stations.find((s) => s.state === "here" && s.actions);

  return (
    <section aria-label="Where it stands" className="mt-6 flex items-center gap-6 rounded-lg border bg-card px-5 py-4">
      <ol className="flex min-w-0 flex-1 items-start">
        {stations.map((s, i) => {
          const prev = stations[i - 1];
          const lit = !!prev && prev.state !== "ahead" && s.state !== "ahead";
          return (
            <li key={s.key} className={cx("flex min-w-0 items-start", i > 0 && "flex-1")}>
              {i > 0 && (
                <span aria-hidden className="relative mt-[9px] h-[3px] min-w-6 flex-1 rounded-full" style={{ background: lit ? s.color : "var(--border)" }}>
                  {/* Feedback comes from people using what's shared: a stop on the stretch after Live. */}
                  {i === liveAt + 1 && <FeedbackDot count={view.openFeedback} fixing={fixing} tool={view.id} onOpen={props.onFeedback} />}
                </span>
              )}
              <StationDot station={s} />
            </li>
          );
        })}
      </ol>
      {next && <div className="flex shrink-0 gap-1.5 border-l pl-5">{next.actions}</div>}
    </section>
  );
}

/** A station: its dot and name on the line, and its card on hover or focus (or a tap, on touch). */
function StationDot({ station: s }: { station: Station }) {
  const filled = s.state !== "ahead";
  const [pinned, setPinned] = useState(false);
  return (
    <div className="group relative flex flex-col items-center" onMouseLeave={() => setPinned(false)}>
      <button
        type="button"
        aria-expanded={pinned}
        aria-label={`${s.label}${s.status ? `: ${s.status}` : ""}`}
        onClick={() => setPinned((p) => !p)}
        className="flex flex-col items-center rounded-sm px-1 outline-none focus-visible:ring-3 focus-visible:ring-ring/40"
      >
        <span className="relative flex size-5 items-center justify-center">
          {s.state === "here" && <span className={cx("absolute inset-0 rounded-full", s.pulse && "animate-ping")} style={{ background: `color-mix(in oklab, ${s.color} 30%, transparent)` }} />}
          <span
            className="relative size-3 rounded-full border-[3px] transition-transform group-hover:scale-125"
            style={{ borderColor: filled ? s.color : "var(--muted-foreground)", background: filled && s.state !== "here" ? s.color : "var(--card)", opacity: filled ? 1 : 0.6 }}
          />
        </span>
        <span className={cx("mt-1.5 text-xs whitespace-nowrap", s.state === "here" ? "font-medium text-foreground" : filled ? "text-foreground" : "text-muted-foreground")}>{s.label}</span>
        {s.status && (
          <span className="mt-0.5 text-[11px] font-medium whitespace-nowrap" style={{ color: s.color }}>
            {s.status}
          </span>
        )}
      </button>
      <Card station={s} open={pinned} />
    </div>
  );
}

/** The station's card: what's there, when, and what you can do. */
function Card({ station: s, open }: { station: Station; open: boolean }) {
  return (
    // pt-2 bridges the gap, so the pointer can move from the dot into the card without it closing.
    <div className={cx("absolute top-full left-1/2 z-30 w-72 -translate-x-1/2 pt-2", open ? "block" : "hidden group-focus-within:block group-hover:block")}>
      <div className="rounded-lg border bg-card p-3.5 text-left shadow-lg">
        <div className="flex items-center gap-2 text-sm">
          <span aria-hidden className="size-2 rounded-full" style={{ background: s.color }} />
          <span className="font-medium">{s.label}</span>
          {s.status && (
            <span className="rounded-sm px-1.5 py-px text-[11px] font-medium" style={{ color: s.color, background: `color-mix(in oklab, ${s.color} 14%, transparent)` }}>
              {s.status}
            </span>
          )}
          {s.when && <span className="ml-auto truncate text-xs text-muted-foreground">{s.when}</span>}
        </div>
        {s.detail && <div className="mt-2 text-sm">{s.detail}</div>}
        {s.actions && <div className="mt-3 flex flex-wrap gap-1.5">{s.actions}</div>}
      </div>
    </div>
  );
}

/** Feedback: a small blue stop on the line after Live, with how many are open. */
function FeedbackDot({ count, fixing, tool, onOpen }: { count: number; fixing: number[]; tool: string; onOpen: () => void }) {
  const [pinned, setPinned] = useState(false);
  return (
    <span className="group absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2" onMouseLeave={() => setPinned(false)}>
      <button
        type="button"
        aria-label={`Feedback: ${count} open`}
        aria-expanded={pinned}
        onClick={() => setPinned((p) => !p)}
        className="relative flex size-4 items-center justify-center rounded-full outline-none focus-visible:ring-3 focus-visible:ring-ring/40"
      >
        <span className="size-2.5 rounded-full ring-[3px] ring-card transition-transform group-hover:scale-125" style={{ background: COLOR.feedback }} />
        {count > 0 && (
          <span className="absolute -top-3 left-2.5 rounded-sm px-1 text-[10px] leading-4 font-semibold text-white tabular-nums" style={{ background: COLOR.feedback }}>
            {count}
          </span>
        )}
      </button>
      <span className={cx("absolute top-full left-1/2 z-30 w-64 -translate-x-1/2 pt-9", pinned ? "block" : "hidden group-focus-within:block group-hover:block")}>
        <span className="block rounded-lg border bg-card p-3.5 text-left shadow-lg">
          <span className="flex items-center gap-2 text-sm">
            <span aria-hidden className="size-2 rounded-full" style={{ background: COLOR.feedback }} />
            <span className="font-medium">Feedback</span>
            <span className="ml-auto text-xs text-muted-foreground">{count ? `${count} open` : "none open"}</span>
          </span>
          <span className="mt-2 block text-sm text-muted-foreground">
            What people using it ask for. Claude builds a fix as a new preview.
            {fixing.length > 0 && (
              <span className="mt-1.5 flex flex-wrap items-center gap-1 text-xs">
                The waiting preview fixes
                {fixing.map((n) => (
                  <a key={n} href={`/tools/${tool}?view=feedback&issue=${n}`} className="rounded-sm bg-muted px-1 font-medium text-foreground hover:underline">
                    #{n}
                  </a>
                ))}
              </span>
            )}
          </span>
          <button type="button" onClick={onOpen} className={buttonClass("outline", "sm", "mt-3")}>
            Open feedback
          </button>
        </span>
      </span>
    </span>
  );
}
