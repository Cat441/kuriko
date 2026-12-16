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
  /** Building is a small stop: no detail or buttons. */
  small?: boolean;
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
      small: true,
      state: moving ? "here" : view.deploys.some((d) => d.state === "ready") ? "passed" : "ahead",
      pulse: !!moving,
      status: moving ? (moving.state === "uploading" ? "Uploading" : moving.state === "deploying" ? "Starting" : "Building") : null,
      when: moving ? ago(moving.createdAt, now) : null,
    },
    {
      key: "preview",
      label: "Preview",
      color: COLOR.preview,
      state: waiting && !pending ? "here" : waiting || live ? "passed" : "ahead",
      status: waiting ? "Ready" : null,
      when: waiting ? ago(waiting.createdAt, now) : null,
      detail: waiting ? (waiting.message ?? "A new version, not live yet.") : <span className="text-muted-foreground">Nothing new</span>,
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
              "An admin approves it"
            ) : review?.status === "rejected" ? (
              review.note ? `“${review.note}”` : `By ${review.by.split("@")[0]}`
            ) : (
              <span className="text-muted-foreground">Before everyone gets it</span>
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

  const at = stations.findIndex((s) => s.key === "preview");
  const fixing = waiting?.fixes ?? [];
  // The branch is lit when the waiting preview fixes some of it.
  const branch = fixing.length ? COLOR.feedback : "var(--border)";
  const columns = stations.map((s) => (s.small ? "minmax(5.5rem,0.55fr)" : "minmax(9rem,1fr)")).join(" ");

  return (
    <section aria-label="Where it stands" className="mt-6 overflow-x-auto rounded-lg border bg-card">
      <div className="min-w-[44rem] px-2 pt-3 pb-4">
        {/* Feedback, the branch line: it joins the main line at Preview, where new versions start. */}
        <div aria-label="Feedback" className="grid h-8" style={{ gridTemplateColumns: columns }}>
          {stations.slice(0, at).map((s, i) => (
            <div key={s.key} className="flex items-start">
              {i === 0 && (
                <button
                  type="button"
                  onClick={props.onFeedback}
                  className="relative z-10 ml-1 flex h-6 shrink-0 items-center gap-1.5 rounded-sm border bg-card px-2 text-xs whitespace-nowrap transition-colors hover:bg-muted"
                >
                  <span aria-hidden className="size-1.5 rounded-full" style={{ background: COLOR.feedback }} />
                  <span className="font-medium">Feedback</span>
                  <span className="text-muted-foreground">{view.openFeedback ? `${view.openFeedback} open` : "none open"}</span>
                </button>
              )}
              <span aria-hidden className="mt-[10.5px] h-[3px] flex-1" style={{ background: branch }} />
            </div>
          ))}
          <div className="relative">
            {/* along to the middle, then down into Preview's station */}
            <span aria-hidden className="absolute top-[10.5px] left-0 h-[3px] w-1/2 rounded-r-full" style={{ background: branch }} />
            <span aria-hidden className="absolute top-[10.5px] -bottom-[6px] left-1/2 w-[3px] -translate-x-1/2 rounded-t-full" style={{ background: branch }} />
          </div>
        </div>

        {/* The main line, through every station. */}
        <ol className="grid" style={{ gridTemplateColumns: columns }}>
          {stations.map((s, i) => {
            const prev = stations[i - 1];
            const next = stations[i + 1];
            const lit = (a: Station | undefined, b: Station | undefined) => !!a && !!b && a.state !== "ahead" && b.state !== "ahead";
            return (
              <li key={s.key} className="flex min-w-0 flex-col items-center text-center">
                <div aria-hidden className="relative flex h-5 w-full items-center">
                  <span className={cx("h-[3px] flex-1", !prev && "opacity-0")} style={{ background: lit(prev, s) ? s.color : "var(--border)" }} />
                  <Dot station={s} />
                  <span className={cx("h-[3px] flex-1", !next && "opacity-0")} style={{ background: lit(s, next) ? next!.color : "var(--border)" }} />
                </div>
                <p className="mt-2 flex items-center gap-1.5 text-sm">
                  <span className={cx("font-medium", s.state === "ahead" && "text-muted-foreground")}>{s.label}</span>
                  {s.status && (
                    <span className="rounded-sm px-1.5 py-px text-[11px] font-medium" style={{ color: s.color, background: `color-mix(in oklab, ${s.color} 14%, transparent)` }}>
                      {s.status}
                    </span>
                  )}
                </p>
                <p className="mt-0.5 h-4 text-xs text-muted-foreground">{s.when}</p>
                {!s.small && (
                  <>
                    <p className="mt-1 line-clamp-2 w-full px-2 text-sm" title={typeof s.detail === "string" ? s.detail : undefined}>
                      {s.detail}
                    </p>
                    {s.key === "preview" && fixing.length > 0 && (
                      <p className="mt-1 flex flex-wrap justify-center gap-1 text-xs text-muted-foreground">
                        fixes
                        {fixing.map((n) => (
                          <a key={n} href={`/tools/${view.id}?view=feedback&issue=${n}`} className="rounded-sm bg-muted px-1 font-medium text-foreground hover:underline">
                            #{n}
                          </a>
                        ))}
                      </p>
                    )}
                    {s.actions && <div className="mt-auto flex flex-wrap justify-center gap-1.5 pt-3">{s.actions}</div>}
                  </>
                )}
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}

function Dot({ station: s }: { station: Station }) {
  const filled = s.state !== "ahead";
  return (
    <span className="relative flex size-5 shrink-0 items-center justify-center">
      {s.state === "here" && <span className={cx("absolute inset-0 rounded-full", s.pulse && "animate-ping")} style={{ background: `color-mix(in oklab, ${s.color} 30%, transparent)` }} />}
      <span
        className="relative size-3 rounded-full border-[3px]"
        style={{ borderColor: filled ? s.color : "var(--muted-foreground)", background: filled ? (s.state === "here" ? "var(--card)" : s.color) : "var(--card)", opacity: filled ? 1 : 0.6 }}
      />
    </span>
  );
}
