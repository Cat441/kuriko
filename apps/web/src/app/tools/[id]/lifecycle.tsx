"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { DeployRow, ToolView } from "@/lib/tool-page.ts";
import { ago } from "@/lib/ago.ts";
import { shareSummary } from "./share-panel.tsx";
import { buttonClass, cx } from "@/components/ui.tsx";

/** The newest preview that's newer than what's live: the one waiting for someone to look at it. */
export function newerPreview(view: ToolView): DeployRow | null {
  const live = view.deploys.find((d) => d.live);
  const newest = view.deploys.find((d) => d.state === "ready");
  if (!newest || newest.live) return null;
  return !live || Date.parse(newest.createdAt) > Date.parse(live.createdAt) ? newest : null;
}

const MOVING: DeployRow["state"][] = ["uploading", "building", "deploying"];

/**
 * A tool's line from preview to live to shared, like a tube map: each stop says what's there and its
 * next step, so publishing isn't buried in the list of deployments.
 */
export function Lifecycle(props: {
  view: ToolView;
  now: number;
  busy: string | null;
  onPreview: (deploy: string) => void;
  onPublish: (deploy: string) => void;
  /** The tool's share button (its owner's or an admin's), or null. */
  share: ReactNode;
}) {
  const { view, now } = props;
  const moving = view.deploys.find((d) => MOVING.includes(d.state));
  const waiting = newerPreview(view);
  const live = view.live ? view.deploys.find((d) => d.id === view.live!.deploy) : null;
  const shared = shareSummary(view.sharing);
  const sharedWithAnyone = shared !== "Only me";
  // Publishing changes what people open: it asks once more, and forgets after a few seconds.
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!asking) return;
    const t = setTimeout(() => setAsking(false), 6000);
    return () => clearTimeout(t);
  }, [asking]);

  const stops: Stop[] = [
    {
      key: "preview",
      label: "Preview",
      color: "#f97316",
      on: !!(waiting || moving),
      pulse: !!moving,
      title: moving ? (moving.state === "building" ? "Building" : moving.state === "uploading" ? "Uploading" : "Starting") : waiting ? "Ready to look at" : "Nothing new",
      detail: moving
        ? `Started ${ago(moving.createdAt, now)}`
        : waiting
          ? `${waiting.message ?? `Made ${ago(waiting.createdAt, now)}`}${waiting.fixes.length ? ` · fixes ${waiting.fixes.map((n) => `#${n}`).join(", ")}` : ""}`
          : "Ask Claude for a change; it lands here first.",
      when: waiting && !moving ? ago(waiting.createdAt, now) : null,
      actions: waiting && !moving && (
        <>
          {!asking && (
            <button type="button" onClick={() => props.onPreview(waiting.id)} className={buttonClass("outline", "sm")}>
              Preview
            </button>
          )}
          {asking ? (
            <>
              <button type="button" onClick={() => (setAsking(false), props.onPublish(waiting.id))} className={buttonClass("primary", "sm")}>
                {live ? "Yes, make it live" : "Yes, publish"}
              </button>
              <button type="button" onClick={() => setAsking(false)} className={buttonClass("ghost", "sm")}>
                Cancel
              </button>
            </>
          ) : (
            <button type="button" disabled={!!props.busy} onClick={() => setAsking(true)} className={buttonClass("primary", "sm")}>
              {props.busy === `publish:${waiting.id}` ? "Publishing…" : live ? "Make live" : "Publish"}
            </button>
          )}
        </>
      ),
    },
    {
      key: "live",
      label: "Live",
      color: "#10b981",
      on: !!live,
      title: live ? "Live" : "Not published",
      detail: live && view.live ? (live.message ?? "What people open") : "Nobody can open it until a preview is published.",
      when: view.live ? `${view.live.kind === "rollback" ? "Rolled back" : "Published"} ${ago(view.live.at, now)}` : null,
      actions: live && (
        <button type="button" onClick={() => props.onPreview(live.id)} className={buttonClass("outline", "sm")}>
          Open
        </button>
      ),
    },
    {
      key: "shared",
      label: "Shared",
      color: "#2f5bff",
      on: !!live && sharedWithAnyone,
      title: view.canShare ? (sharedWithAnyone ? `With ${shared === "Everyone" ? "everyone" : shared}` : "Only you") : "Shared by its owner",
      detail: !live ? "Share it once it's live." : sharedWithAnyone ? "They open the live version." : "Share it when it's ready for others.",
      when: null,
      actions: props.share,
    },
  ];

  return (
    <section aria-label="Where it stands" className="mt-8 rounded-lg border bg-card">
      <ol className="grid sm:grid-cols-3">
        {stops.map((s, i) => (
          <li key={s.key} className={cx("relative flex flex-col p-5", i > 0 && "border-t sm:border-t-0")}>
            {/* the line, through each stop */}
            <div aria-hidden className="-mx-5 mb-4 flex items-center">
              <span className={cx("h-[3px] flex-1", i === 0 ? "opacity-0" : "")} style={{ background: stops[i - 1]?.on && s.on ? s.color : "var(--border)" }} />
              <span className="relative flex size-4 items-center justify-center">
                {s.pulse && <span className="absolute inline-flex size-full animate-ping rounded-full opacity-50" style={{ background: s.color }} />}
                <span className="relative size-4 rounded-full border-[3px] bg-card" style={{ borderColor: s.on ? s.color : "var(--border)" }} />
              </span>
              <span className={cx("h-[3px] flex-1", i === stops.length - 1 ? "opacity-0" : "")} style={{ background: s.on && stops[i + 1]?.on ? s.color : "var(--border)" }} />
            </div>
            <p className="text-center text-xs font-medium tracking-wide text-muted-foreground uppercase">{s.label}</p>
            <p className={cx("mt-1 text-center font-medium", !s.on && "text-muted-foreground")}>{s.title}</p>
            <p className="mt-1 line-clamp-2 text-center text-sm text-muted-foreground" title={s.detail}>
              {s.detail}
            </p>
            {s.when && <p className="mt-1 text-center text-xs text-muted-foreground">{s.when}</p>}
            {s.actions && <div className="mt-auto flex justify-center gap-2 pt-4">{s.actions}</div>}
          </li>
        ))}
      </ol>
    </section>
  );
}

interface Stop {
  key: string;
  label: string;
  color: string;
  on: boolean;
  pulse?: boolean;
  title: string;
  detail: string;
  when: string | null;
  actions: ReactNode;
}
