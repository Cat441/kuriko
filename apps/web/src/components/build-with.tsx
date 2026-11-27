"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ClientMark } from "./client-mark.tsx";
import { CopyCommand } from "./copy-command.tsx";

/** The AI apps an install allows, as the home page offers them (ids from KNOWN_CLIENTS). */
export interface BuildClient {
  id: string;
  name: string;
}

interface Step {
  title: string;
  body: ReactNode;
  /** Something to copy: a shell command (with a prompt) or text such as a URL or a config file. */
  copy?: { text: string; shell?: boolean };
}

const STORE = "kuriko.build-with";
const Code = ({ children }: { children: ReactNode }) => (
  <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">{children}</code>
);
const B = ({ children }: { children: ReactNode }) => <strong className="font-medium text-foreground">{children}</strong>;

/** An address on this machine: localhost, a name under it, or a loopback IP. */
export const isLocal = (url: string) => {
  try {
    return /^(([a-z0-9-]+\.)*localhost|127\.0\.0\.1|\[::1\])$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
};

/**
 * Connecting and signing in, per app. These apps change their settings screens often: keep the
 * wording to what's stable (the command, the URL, where to sign in) rather than exact menu paths.
 */
function setup(id: string, url: string): Step[] | null {
  // A Kuriko on this machine is "kuriko-local", as npm run try and the README say, so it never clashes
  // with a real install someone has connected as "kuriko".
  const local = isLocal(url);
  const name = local ? "kuriko-local" : "kuriko";
  const label = local ? "Kuriko (local)" : "Kuriko";
  switch (id) {
    case "claude-code":
      return [
        { title: "Connect Kuriko", body: <p>Run this once in your terminal:</p>, copy: { text: `claude mcp add --transport http ${name} ${url}`, shell: true } },
        { title: "Sign in from Claude Code", body: <p>In Claude Code, run <Code>/mcp</Code>, pick <B>{name}</B> and sign in.</p> },
      ];
    case "claude":
      return [
        {
          title: "Add Kuriko as a connector",
          body: <p>In Claude, open <B>Settings → Connectors</B>, add a custom connector named <B>{label}</B> with this URL:</p>,
          copy: { text: url },
        },
        { title: "Sign in from Claude", body: <p>Click <B>Connect</B> on the {label} connector and sign in, then turn it on for your chat.</p> },
      ];
    case "codex":
      return [
        { title: "Connect Kuriko", body: <p>Run this once in your terminal:</p>, copy: { text: `codex mcp add ${name} --url ${url}`, shell: true } },
        { title: "Sign in from Codex", body: <p>Then run this and sign in in the browser it opens:</p>, copy: { text: `codex mcp login ${name}`, shell: true } },
      ];
    case "chatgpt":
      return [
        {
          title: "Add Kuriko as a connector",
          body: <p>In ChatGPT&apos;s settings, turn on <B>developer mode</B> (under Apps, Advanced), then create a connector with this URL and OAuth sign-in:</p>,
          copy: { text: url },
        },
        { title: "Sign in from ChatGPT", body: <p>Sign in when ChatGPT asks, then add Kuriko to your chat from the tools menu.</p> },
      ];
    case "vscode":
      return [
        { title: "Connect Kuriko", body: <p>Run this once in your terminal:</p>, copy: { text: `code --add-mcp '${JSON.stringify({ name, type: "http", url })}'`, shell: true } },
        { title: "Sign in from VS Code", body: <p>In Copilot Chat&apos;s agent mode, start <B>{name}</B> (MCP: List Servers) and allow the sign-in it asks for.</p> },
      ];
    case "cursor":
      return [
        {
          title: "Connect Kuriko",
          body: <p>Add this to <Code>~/.cursor/mcp.json</Code> (or merge it into what&apos;s there):</p>,
          copy: { text: JSON.stringify({ mcpServers: { [name]: { url } } }, null, 2) },
        },
        { title: "Sign in from Cursor", body: <p>In Cursor&apos;s settings, under MCP, <B>{name}</B> says it needs a login: click it and sign in.</p> },
      ];
    case "lovable":
      return [
        { title: "Add Kuriko as a connector", body: <p>In Lovable&apos;s connectors, add a custom MCP server named <B>{label}</B> with this URL:</p>, copy: { text: url } },
        { title: "Sign in from Lovable", body: <p>Sign in when Lovable asks. It works as you, with your access.</p> },
      ];
    default:
      return null;
  }
}

/** "Build with [app]": pick an AI app, see how to connect it to Kuriko. */
export function BuildWith({ clients, url }: { clients: BuildClient[]; url: string }) {
  const [id, setId] = useState(clients[0]?.id ?? "");
  // Remember the last pick per browser; the first allowed app until then.
  useEffect(() => {
    try {
      const saved = localStorage.getItem(STORE);
      if (saved && clients.some((c) => c.id === saved)) setId(saved);
    } catch {}
  }, [clients]);
  function pick(next: string) {
    setId(next);
    try {
      localStorage.setItem(STORE, next);
    } catch {}
  }

  const client = clients.find((c) => c.id === id);
  const steps = client ? setup(client.id, url) : null;

  return (
    <>
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b pb-3">
        <h2 className="flex flex-wrap items-center gap-x-2 gap-y-1 text-lg font-semibold tracking-tight">
          Build with
          {clients.length > 1 ? (
            <ClientPicker clients={clients} value={id} onChange={pick} />
          ) : client ? (
            <span className="inline-flex items-center gap-2 self-center">
              <ClientMark id={client.id} name={client.name} />
              {client.name}
            </span>
          ) : (
            "an AI app"
          )}
        </h2>
        <p className="text-sm text-muted-foreground">Your builder, with Kuriko&apos;s guardrails</p>
      </div>

      {!client ? (
        <p className="mt-4 rounded-xl border border-dashed px-6 py-8 text-center text-sm text-muted-foreground">
          No AI apps are allowed to connect to Kuriko here yet. A Kuriko admin can allow one in policy.yaml (clients).
        </p>
      ) : (
        <ol className="mt-4 grid gap-3 md:grid-cols-3">
          {(steps ?? []).map((s, i) => (
            <StepCard key={`${client.id}-${i}`} n={i + 1} title={s.title}>
              {s.body}
              {s.copy && (
                <div className="mt-3">
                  <CopyCommand command={s.copy.text} prompt={s.copy.shell ?? false} />
                </div>
              )}
            </StepCard>
          ))}
          <StepCard n={(steps?.length ?? 0) + 1} title="Ask for a tool">
            <p>
              Describe it and the data it needs, e.g. <em className="text-foreground">&ldquo;a board of open deals by stage&rdquo;</em>. Kuriko checks the data is yours to use.
            </p>
          </StepCard>
        </ol>
      )}
    </>
  );
}

/** The app menu in the heading: each app with its mark, like a select. */
function ClientPicker({ clients, value, onChange }: { clients: BuildClient[]; value: string; onChange: (id: string) => void }) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const root = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const current = clients.find((c) => c.id === value) ?? clients[0]!;

  useEffect(() => {
    if (!open) return;
    list.current?.focus();
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  function show() {
    setActive(Math.max(0, clients.findIndex((c) => c.id === value)));
    setOpen(true);
  }
  function choose(i: number) {
    onChange(clients[i]!.id);
    setOpen(false);
    button.current?.focus();
  }
  function onKey(e: KeyboardEvent) {
    const last = clients.length - 1;
    const keys: Record<string, () => void> = {
      ArrowDown: () => setActive((a) => Math.min(last, a + 1)),
      ArrowUp: () => setActive((a) => Math.max(0, a - 1)),
      Home: () => setActive(0),
      End: () => setActive(last),
      Enter: () => choose(active),
      " ": () => choose(active),
      Escape: () => {
        setOpen(false);
        button.current?.focus();
      },
      Tab: () => setOpen(false),
    };
    const k = keys[e.key];
    if (!k) return;
    if (e.key !== "Tab") e.preventDefault();
    k();
  }

  return (
    <span ref={root} className="relative inline-flex self-center">
      <button
        ref={button}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={`Build with ${current.name}. Choose an app`}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            show();
          }
        }}
        className="inline-flex items-center gap-2 rounded-md border bg-background py-1 pr-2 pl-1.5 text-lg font-semibold tracking-tight outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <ClientMark id={current.id} name={current.name} />
        {current.name}
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden className={`size-3.5 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open && (
        <ul
          ref={list}
          id={listId}
          role="listbox"
          tabIndex={-1}
          aria-label="AI app"
          aria-activedescendant={`${listId}-${active}`}
          onKeyDown={onKey}
          className="absolute top-full left-0 z-20 mt-1.5 w-56 rounded-lg border bg-card p-1 text-sm font-normal tracking-normal text-card-foreground shadow-md outline-none"
        >
          {clients.map((c, i) => (
            <li
              key={c.id}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={c.id === value}
              onPointerEnter={() => setActive(i)}
              onClick={() => choose(i)}
              className={`flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 ${i === active ? "bg-muted" : ""}`}
            >
              <ClientMark id={c.id} name={c.name} />
              <span className="flex-1">{c.name}</span>
              {c.id === value && (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden className="size-3.5 text-muted-foreground">
                  <path d="M20 6 9 17l-5-5" />
                </svg>
              )}
            </li>
          ))}
        </ul>
      )}
    </span>
  );
}

function StepCard({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    // min-w-0: a long one-line command scrolls inside its box instead of widening the grid.
    <li className="min-w-0">
      <div className="h-full rounded-xl border bg-card p-4 text-sm text-muted-foreground">
        <div className="flex items-center gap-2.5">
          <span className="flex size-6 items-center justify-center rounded-full bg-primary font-mono text-xs text-primary-foreground">{n}</span>
          <h3 className="font-medium text-foreground">{title}</h3>
        </div>
        <div className="mt-3 leading-relaxed">{children}</div>
      </div>
    </li>
  );
}
