"use client";

import { useCallback, useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import type { DeployRow, ToolView } from "@/lib/tool-page.ts";
import { SharePanel } from "./share-panel.tsx";
import { ArrowUpCircle, Badge, Check, ExternalLink, Eye, Lock, MoreHorizontal, RotateCcw, ScrollText, X, buttonClass, cx } from "@/components/ui.tsx";

const MOVING: DeployRow["state"][] = ["uploading", "building", "deploying"];

const STATUS: Record<DeployRow["state"], { label: string; dot: string; text: string }> = {
  uploading: { label: "Uploading", dot: "bg-sky-500 animate-pulse", text: "text-sky-700 dark:text-sky-400" },
  building: { label: "Building", dot: "bg-amber-500 animate-pulse", text: "text-amber-700 dark:text-amber-400" },
  deploying: { label: "Starting", dot: "bg-amber-500 animate-pulse", text: "text-amber-700 dark:text-amber-400" },
  ready: { label: "Ready", dot: "bg-emerald-500", text: "text-emerald-700 dark:text-emerald-400" },
  failed: { label: "Failed", dot: "bg-red-500", text: "text-red-700 dark:text-red-400" },
};

function ago(iso: string, now: number) {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return d < 30 ? `${d}d ago` : new Date(iso).toLocaleDateString();
}

const person = (email: string) => email.split("@")[0];

export function DeploysView({ initial, onChange, onPreview }: { initial: ToolView; onChange?: (v: ToolView) => void; onPreview: (deploy: string) => void }) {
  const [view, setViewState] = useState(initial);
  const setView = useCallback((v: ToolView) => (setViewState(v), onChange?.(v)), [onChange]);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(() => initial.deploys.find((d) => MOVING.includes(d.state))?.id ?? null);

  const refresh = useCallback(async () => {
    const r = await fetch(`/tools/${initial.id}/state`, { cache: "no-store" });
    if (r.ok) setView(await r.json());
  }, [initial.id, setView]);

  // Follow deploys while they move; otherwise look now and then (Claude may deploy at any time).
  useEffect(() => {
    const t = setInterval(() => void refresh(), view.inFlight ? 2500 : 15000);
    return () => clearInterval(t);
  }, [refresh, view.inFlight]);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  // A new deploy appearing opens its log, as it would on a deploy dashboard.
  const newest = view.deploys[0];
  const seen = useRef(newest?.id);
  useEffect(() => {
    if (newest && newest.id !== seen.current) {
      seen.current = newest.id;
      if (MOVING.includes(newest.state)) setOpen(newest.id);
    }
  }, [newest]);

  async function act(key: string, body: Record<string, string>) {
    setBusy(key);
    setError(null);
    try {
      const r = await fetch(`/tools/${view.id}/action`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const out = (await r.json().catch(() => ({}))) as { error?: string };
      if (!r.ok) setError(out.error ?? "That didn't work. Try again.");
      // 202: it waits for an admin's review (the banner below shows it once the page refreshes).
      await refresh();
    } finally {
      setBusy(null);
    }
  }

  const live = view.live ? view.deploys.find((d) => d.id === view.live!.deploy) : null;

  return (
    <div className="mt-6">
      {/* ---------------------------------------------------------------- the tool */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-3xl font-semibold tracking-[-0.03em]">{view.name}</h1>
          <p className="mt-1 max-w-xl text-sm text-muted-foreground">{view.description}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {view.canShare && <SharePanel view={view} onChanged={refresh} />}
          {view.live ? (
            <button type="button" onClick={() => onPreview(view.live!.deploy)} className={buttonClass("primary")}>
              Visit
            </button>
          ) : (
            <span className={buttonClass("primary", "md", "pointer-events-none opacity-50")}>Visit</span>
          )}
        </div>
      </div>

      {view.review && <ReviewNote review={view.review} />}

      {error && (
        <p role="alert" className="mt-6 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}

      {/* ---------------------------------------------------------------- live */}
      <section className="mt-8 rounded-xl border bg-card">
        <div className="flex items-center justify-between gap-4 border-b px-5 py-3">
          <p className="flex items-center gap-2 text-sm font-medium">
            {live ? (
              <span className="relative flex size-2">
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-500 opacity-60" />
                <span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
              </span>
            ) : (
              <span className="size-2 rounded-full bg-muted-foreground/40" />
            )}
            {live ? "Live version" : "Not published"}
          </p>
          {view.live && (
            <Confirm
              label="Instant rollback"
              confirm={view.rollbackTo ? `Roll back to ${view.rollbackTo}?` : ""}
              disabled={!view.rollbackTo || !!busy}
              busy={busy === "rollback"}
              title={view.rollbackTo ? `Put ${view.rollbackTo} back live` : "Nothing earlier to roll back to"}
              onConfirm={() => act("rollback", { action: "rollback" })}
              small
            />
          )}
        </div>
        {live && view.live ? (
          <dl className="grid grid-cols-2 gap-x-6 gap-y-4 px-5 py-4 text-sm sm:grid-cols-4">
            <Fact label="Deployment">
              <span className="font-mono text-[13px]">{live.id}</span>
            </Fact>
            <Fact label="Status">
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-emerald-500" />
                Ready <span className="text-muted-foreground tabular-nums">{took(live, now)}</span>
              </span>
            </Fact>
            <Fact label={view.live.kind === "rollback" ? "Rolled back" : "Published"}>
              {ago(view.live.at, now)} by {person(view.live.by)}
            </Fact>
            <Fact label="What changed">{live.message ?? <span className="text-muted-foreground">—</span>}</Fact>
          </dl>
        ) : (
          <p className="px-5 py-4 text-sm text-muted-foreground">Nobody can open {view.name} yet. Publish a ready deploy below to make it live.</p>
        )}
      </section>

      {/* ---------------------------------------------------------------- deployments */}
      <section className="mt-10">
        <div className="flex items-baseline justify-between">
          <h2 className="font-medium">Deployments</h2>
          <p className="text-xs text-muted-foreground">
            {view.inFlight ? (
              <span className="inline-flex items-center gap-1.5">
                <span className="size-1.5 animate-pulse rounded-full bg-amber-500" />
                updating live
              </span>
            ) : (
              `${view.deploys.length} ${view.deploys.length === 1 ? "deploy" : "deploys"}`
            )}
          </p>
        </div>
        {view.deploys.length === 0 ? (
          <p className="mt-4 rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground">
            No deploys yet. Ask Claude to deploy {view.name}; it shows up here as it builds.
          </p>
        ) : (
          <ul className="mt-3 divide-y overflow-visible rounded-lg border bg-card">
            {view.deploys.map((d) => (
              <DeployItem
                key={d.id}
                d={d}
                now={now}
                open={open === d.id}
                onToggle={() => setOpen(open === d.id ? null : d.id)}
                busy={busy}
                onPublish={() => act(`publish:${d.id}`, { action: "publish", deploy: d.id })}
                toolId={view.id}
                hasLive={!!view.live}
                onPreview={() => onPreview(d.id)}
              />
            ))}
          </ul>
        )}
      </section>

      {/* ---------------------------------------------------------------- archive */}
      <section className="mt-10 flex flex-col gap-3 rounded-xl border px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-sm font-medium">Archive {view.name}</h2>
          <p className="mt-1 max-w-xl text-sm text-muted-foreground">
            Nobody can open it or change its records until you restore it, from Kuriko&apos;s home page or by asking Claude. Its versions, records and sharing stay as they are.
          </p>
        </div>
        <Confirm
          label="Archive"
          confirm={`Archive ${view.name}?`}
          disabled={!!busy}
          busy={busy === "archive"}
          onConfirm={async () => {
            setBusy("archive");
            setError(null);
            const r = await fetch(`/tools/${view.id}/action`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "archive" }) });
            if (r.ok) return window.location.assign("/");
            setError(((await r.json().catch(() => ({}))) as { error?: string }).error ?? "That didn't work. Try again.");
            setBusy(null);
          }}
          small
        />
      </section>
    </div>
  );
}

/** How long a deploy took (upload to preview), or has been going. */
function took(d: DeployRow, now: number) {
  const end = MOVING.includes(d.state) ? now : new Date(d.updatedAt).getTime();
  const s = Math.max(0, Math.round((end - new Date(d.createdAt).getTime()) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.round(s / 3600)}h`;
}

function Avatar({ email }: { email: string }) {
  const initials = person(email).split(/[._-]/).map((w) => w[0]).filter(Boolean).slice(0, 2).join("").toUpperCase();
  return (
    <span title={email} className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-[9px] font-semibold text-muted-foreground">
      {initials || "?"}
    </span>
  );
}

function DeployItem(props: {
  d: DeployRow;
  now: number;
  open: boolean;
  onToggle: () => void;
  busy: string | null;
  onPublish: () => void;
  toolId: string;
  hasLive: boolean;
  onPreview: () => void;
}) {
  const { d, now, open } = props;
  const s = STATUS[d.state];
  const canPublish = d.state === "ready" && !d.live;
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!asking) return;
    const t = setTimeout(() => setAsking(false), 6000);
    return () => clearTimeout(t);
  }, [asking]);
  return (
    <li className={cx("group", open && "bg-muted/30")}>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3 text-sm md:grid md:grid-cols-[9.5rem_8rem_minmax(0,1fr)_8.5rem_auto] md:gap-x-4">
        {/* which deploy, and what it is now (like Vercel's environment line) */}
        <div className="min-w-0">
          <button type="button" onClick={props.onToggle} className="font-mono text-[13px] font-medium hover:underline" title="Show build log">
            {d.id}
          </button>
          {d.state === "ready" && (
            <p className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
              {d.live ? (
                <>
                  Live <Badge tone="green" className="px-1.5 py-0 text-[10px]">Current</Badge>
                </>
              ) : d.wasLiveAt ? (
                "Was live"
              ) : (
                "Preview"
              )}
            </p>
          )}
        </div>
        {/* status */}
        <div className="flex items-center gap-2">
          <span className={cx("size-2 shrink-0 rounded-full", s.dot)} />
          <span className={cx("font-medium", d.state === "ready" ? "text-foreground" : s.text)}>{s.label}</span>
          <span className="text-xs text-muted-foreground tabular-nums">{took(d, now)}</span>
        </div>
        {/* what changed */}
        <div className="w-full min-w-0 md:w-auto">
          {d.message ? <p className="truncate">{d.message}</p> : !(d.state === "failed" && d.error) && <p className="text-muted-foreground">—</p>}
          {d.state === "failed" && d.error && (
            <button type="button" onClick={props.onToggle} className="block max-w-full truncate text-left text-xs text-red-700 hover:underline dark:text-red-400" title={d.error}>
              {d.error}
            </button>
          )}
        </div>
        {/* when, who */}
        <div className="flex items-center gap-2 text-xs text-muted-foreground md:justify-end">
          <span className="tabular-nums">{ago(d.createdAt, now)}</span>
          <span>by</span>
          <Avatar email={d.by} />
        </div>
        {/* actions, in a menu */}
        <div className="ml-auto flex items-center justify-end">
          {asking ? (
            <span className="inline-flex items-center gap-0.5 rounded-md bg-muted pl-2.5 text-xs font-medium whitespace-nowrap">
              {d.wasLiveAt ? "Roll back to this" : props.hasLive ? "Make live" : "Publish"}?
              <button type="button" onClick={() => (setAsking(false), props.onPublish())} aria-label="Yes" className={cx(ICON_BUTTON, "size-7 text-emerald-600 hover:text-emerald-700 dark:text-emerald-400")}>
                <Check />
              </button>
              <button type="button" onClick={() => setAsking(false)} aria-label="Cancel" className={cx(ICON_BUTTON, "size-7")}>
                <X />
              </button>
            </span>
          ) : props.busy === `publish:${d.id}` ? (
            <span className="px-2 text-xs text-muted-foreground">Working…</span>
          ) : (
            <RowMenu
              label={`Actions for ${d.id}`}
              items={[
                canPublish && { label: d.wasLiveAt ? "Roll back to this" : "Publish", icon: d.wasLiveAt ? RotateCcw : ArrowUpCircle, onSelect: () => setAsking(true), disabled: !!props.busy },
                d.previewHref && { label: d.live ? "Open" : "Preview", icon: Eye, onSelect: props.onPreview },
                d.previewHref && { label: "Open in a new tab", icon: ExternalLink, href: d.previewHref },
                { label: open ? "Hide build log" : "Build log", icon: ScrollText, onSelect: props.onToggle },
              ]}
            />
          )}
        </div>
      </div>
      {open && <BuildLog toolId={props.toolId} deploy={d.id} moving={MOVING.includes(d.state)} />}
    </li>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 truncate">{children}</dd>
    </div>
  );
}

const ICON_BUTTON = "relative inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4";

type MenuItem = { label: string; icon: ComponentType<{ className?: string }>; onSelect?: () => void; href?: string; disabled?: boolean };

/** A row's actions behind a ⋯ button. Closes on a choice, a click elsewhere, or Escape. */
function RowMenu({ label, items }: { label: string; items: (MenuItem | false | null | undefined | "")[] }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => (document.removeEventListener("mousedown", away), document.removeEventListener("keydown", esc));
  }, [open]);
  const entries = items.filter((i): i is MenuItem => !!i);
  const row = "flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-sm transition-colors hover:bg-muted disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:text-muted-foreground";
  return (
    <div ref={box} className="relative">
      <button type="button" aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)} className={cx(ICON_BUTTON, open && "bg-muted text-foreground")}>
        <MoreHorizontal />
      </button>
      {open && (
        <div role="menu" className="absolute top-full right-0 z-30 mt-1 w-48 rounded-lg border bg-card p-1 text-card-foreground shadow-lg">
          {entries.map(({ label, icon: Icon, onSelect, href, disabled }) =>
            href ? (
              <a key={label} role="menuitem" href={href} target="_blank" rel="noopener" onClick={() => setOpen(false)} className={row}>
                <Icon />
                {label}
              </a>
            ) : (
              <button key={label} role="menuitem" type="button" disabled={disabled} onClick={() => (setOpen(false), onSelect?.())} className={row}>
                <Icon />
                {label}
              </button>
            ),
          )}
        </div>
      )}
    </div>
  );
}

/** The build log, followed while the build runs. */
function BuildLog({ toolId, deploy, moving }: { toolId: string; deploy: string; moving: boolean }) {
  const [log, setLog] = useState<string | null>(null);
  const box = useRef<HTMLPreElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    let stop = false;
    const load = async () => {
      const r = await fetch(`/tools/${toolId}/log/${deploy}`, { cache: "no-store" });
      const body = (await r.json().catch(() => ({}))) as { log?: string; error?: string };
      if (!stop) setLog(r.ok ? (body.log ?? "") : `Couldn't load the log: ${body.error ?? r.status}`);
    };
    void load();
    const t = moving ? setInterval(load, 2000) : undefined;
    return () => {
      stop = true;
      if (t) clearInterval(t);
    };
  }, [toolId, deploy, moving]);

  useEffect(() => {
    if (box.current && stick.current) box.current.scrollTop = box.current.scrollHeight;
  }, [log]);

  return (
    <div className="px-4 pb-4">
      <pre
        ref={box}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        className="max-h-96 overflow-auto rounded-lg bg-zinc-950 p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap text-zinc-200"
      >
        {log === null ? "Loading…" : log || (moving ? "Waiting for the build to start…" : "No build log for this deploy.")}
        {moving && log ? <span className="animate-pulse text-zinc-500">{"\n"}▍</span> : null}
      </pre>
    </div>
  );
}

/** A button that asks once more before doing something people would notice. */
function Confirm(props: { label: string; confirm: string; onConfirm: () => void; disabled?: boolean; busy?: boolean; primary?: boolean; title?: string; small?: boolean }) {
  const [asking, setAsking] = useState(false);
  const size = props.small ? "sm" : "md";
  useEffect(() => {
    if (!asking) return;
    const t = setTimeout(() => setAsking(false), 5000);
    return () => clearTimeout(t);
  }, [asking]);
  if (props.busy) return <span className={buttonClass(props.primary ? "primary" : "outline", size, "opacity-60")}>Working…</span>;
  return asking ? (
    <span className="inline-flex items-center gap-1">
      <button type="button" onClick={() => (setAsking(false), props.onConfirm())} className={buttonClass("primary", size)}>
        {props.confirm}
      </button>
      <button type="button" onClick={() => setAsking(false)} className={buttonClass("ghost", size)}>
        Cancel
      </button>
    </span>
  ) : (
    <button type="button" onClick={() => setAsking(true)} disabled={props.disabled} title={props.title} className={buttonClass(props.primary ? "primary" : "outline", size)}>
      {props.label}
    </button>
  );
}


/** A change for everyone that waits for an admin (security review S7), or one an admin turned down. */
function ReviewNote({ review }: { review: NonNullable<ToolView["review"]> }) {
  const what = review.kind === "share" ? "Sharing it with everyone" : review.kind === "rollback" ? `Rolling back to ${review.deploy}` : `Publishing ${review.deploy}`;
  return review.status === "pending" ? (
    <p role="status" className="mt-6 rounded-lg border border-border bg-muted/50 px-3 py-2 text-sm">
      {what} waits for a Kuriko admin&apos;s review, since everyone in the company would see it. Nothing changes until they approve.
    </p>
  ) : (
    <p role="status" className="mt-6 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm">
      {what} was turned down by {review.by}
      {review.note ? <>: &ldquo;{review.note}&rdquo;</> : "."}
    </p>
  );
}
