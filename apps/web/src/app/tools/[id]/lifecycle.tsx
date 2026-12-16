"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { DeployRow, ToolView } from "@/lib/tool-page.ts";
import { ago } from "@/lib/ago.ts";
import { shareSummary } from "./share-panel.tsx";
import { buttonClass } from "@/components/ui.tsx";

/** The newest version that's newer than what's live: the one waiting for someone to look at it. */
export function newerPreview(view: ToolView): DeployRow | null {
  const live = view.deploys.find((d) => d.live);
  const newest = view.deploys.find((d) => d.state === "ready");
  if (!newest || newest.live) return null;
  return !live || Date.parse(newest.createdAt) > Date.parse(live.createdAt) ? newest : null;
}

const MOVING: DeployRow["state"][] = ["uploading", "building", "deploying"];

const COLORS = { preview: "#f97316", live: "#10b981", shared: "#2f5bff" } as const;

/**
 * A tool's line from preview to live to shared, like a tube map: a stop each, saying what's there
 * and its one next step, so publishing isn't buried in the list of versions.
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
  const waiting = moving ? null : newerPreview(view);
  const live = view.live ? view.deploys.find((d) => d.id === view.live!.deploy) : null;
  const shared = shareSummary(view.sharing);
  const withAnyone = shared !== "Only me";
  // Publishing changes what people open: it asks once more, and forgets after a few seconds.
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!asking) return;
    const t = setTimeout(() => setAsking(false), 6000);
    return () => clearTimeout(t);
  }, [asking]);

  return (
    <section aria-label="Where it stands" className="mt-6 overflow-hidden rounded-lg border bg-card">
      <ol className="grid divide-y sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        <Stop
          color={COLORS.preview}
          on={!!(waiting || moving)}
          pulse={!!moving}
          label="Preview"
          status={moving ? (moving.state === "building" ? "Building" : moving.state === "uploading" ? "Uploading" : "Starting") : waiting ? "Ready" : null}
          when={moving ? ago(moving.createdAt, now) : waiting ? ago(waiting.createdAt, now) : null}
          detail={
            moving ? (
              (moving.message ?? "A new version is on its way.")
            ) : waiting ? (
              <>
                <span className="block truncate">{waiting.message ?? "A new version, not live yet."}</span>
                {waiting.fixes.length > 0 && <Fixes tool={view.id} numbers={waiting.fixes} />}
              </>
            ) : (
              <span className="text-muted-foreground">Nothing new. Ask Claude for a change; it lands here first.</span>
            )
          }
          actions={
            waiting &&
            (asking ? (
              <>
                <button type="button" onClick={() => (setAsking(false), props.onPublish(waiting.id))} className={buttonClass("primary", "sm")}>
                  {live ? "Yes, make it live" : "Yes, publish"}
                </button>
                <button type="button" onClick={() => setAsking(false)} className={buttonClass("ghost", "sm")}>
                  Cancel
                </button>
              </>
            ) : (
              <>
                <button type="button" disabled={!!props.busy} onClick={() => setAsking(true)} className={buttonClass("primary", "sm")}>
                  {props.busy === `publish:${waiting.id}` ? "Publishing…" : live ? "Make live" : "Publish"}
                </button>
                <button type="button" onClick={() => props.onPreview(waiting.id)} className={buttonClass("outline", "sm")}>
                  Preview
                </button>
              </>
            ))
          }
        />
        <Stop
          color={COLORS.live}
          on={!!live}
          label="Live"
          status={null}
          when={view.live ? `${view.live.kind === "rollback" ? "rolled back" : "published"} ${ago(view.live.at, now)}` : null}
          detail={live ? (live.message ?? "What people open.") : <span className="text-muted-foreground">Nobody can open it until a version is published.</span>}
          actions={
            live && (
              <button type="button" onClick={() => props.onPreview(live.id)} className={buttonClass("outline", "sm")}>
                Open
              </button>
            )
          }
        />
        <Stop
          color={COLORS.shared}
          on={!!live && withAnyone}
          label="Shared"
          status={null}
          when={null}
          detail={
            withAnyone ? (
              <>
                With <span className="font-medium">{shared === "Everyone" ? "everyone" : shared}</span>
                {live ? "." : ", once it's live."}
              </>
            ) : (
              <span className="text-muted-foreground">{view.canShare ? "Only you. Share it when it's ready for others." : "Shared by its owner."}</span>
            )
          }
          actions={props.share}
        />
      </ol>
    </section>
  );
}

function Stop(props: { color: string; on: boolean; pulse?: boolean; label: string; status: string | null; when: string | null; detail: ReactNode; actions: ReactNode }) {
  const { color, on } = props;
  return (
    <li className="relative flex min-w-0 flex-col px-4 pt-4 pb-3.5">
      {/* The line: lit as far as the tool has got. */}
      <span aria-hidden className="absolute inset-x-0 top-0 h-[3px]" style={{ background: on ? color : "var(--border)" }} />
      <div className="flex items-center gap-2 text-sm">
        <span aria-hidden className="relative flex size-2.5 shrink-0">
          {props.pulse && <span className="absolute inline-flex size-full animate-ping rounded-full opacity-60" style={{ background: color }} />}
          <span className="relative size-2.5 rounded-full border-2" style={{ borderColor: on ? color : "var(--muted-foreground)", background: on ? color : "transparent" }} />
        </span>
        <span className="font-medium">{props.label}</span>
        {props.status && (
          <span className="rounded-sm px-1.5 py-px text-[11px] font-medium" style={{ color, background: `color-mix(in oklab, ${color} 14%, transparent)` }}>
            {props.status}
          </span>
        )}
        {props.when && <span className="ml-auto truncate text-xs text-muted-foreground">{props.when}</span>}
      </div>
      <div className="mt-2 line-clamp-2 min-h-10 text-sm">{props.detail}</div>
      {props.actions ? <div className="mt-3 flex gap-2">{props.actions}</div> : <div className="mt-3 h-8" aria-hidden />}
    </li>
  );
}

function Fixes({ tool, numbers }: { tool: string; numbers: number[] }) {
  return (
    <span className="mt-1 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
      fixes
      {numbers.map((n) => (
        <a key={n} href={`/tools/${tool}?view=feedback&issue=${n}`} className="rounded-sm bg-muted px-1 font-medium text-foreground hover:underline">
          #{n}
        </a>
      ))}
    </span>
  );
}
