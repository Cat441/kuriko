"use client";

import { useEffect, useState } from "react";
import { authClient } from "@/lib/auth-client.ts";
import { KurikoLogo, ScribbleShapes, WriteOn } from "@/components/brand.tsx";
import { Database, EyeOff, ShieldCheck, buttonClass } from "@/components/ui.tsx";

const KNOWN_CLIENTS: Record<string, string> = {
  "https://claude.ai/oauth/claude-code-client-metadata": "Claude Code",
  "https://claude.ai/oauth/mcp-oauth-client-metadata": "Claude",
};

export default function Consent() {
  const [query, setQuery] = useState<URLSearchParams | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setQuery(new URLSearchParams(window.location.search)), []);
  if (!query) return null;

  const clientId = query.get("client_id") ?? "";
  const scopes = (query.get("scope") ?? "").split(" ").filter(Boolean);

  async function decide(accept: boolean) {
    setBusy(true);
    setError(null);
    // The client plugin attaches the signed authorization request from this page's URL.
    const { data, error } = await authClient.oauth2.consent({ accept });
    if (error) {
      setError(error.message ?? "Something went wrong");
      setBusy(false);
      return;
    }
    const next = (data as { url?: string; redirectURI?: string } | null)?.url ?? (data as { redirectURI?: string } | null)?.redirectURI;
    if (next) window.location.href = next;
  }

  const app = KNOWN_CLIENTS[clientId] ?? "This app";
  return (
    <main className="relative flex flex-1 flex-col items-center justify-center overflow-hidden px-6 py-16">
      <div aria-hidden className="kuriko-dots pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_55%_50%_at_50%_45%,black,transparent)]" />
      <div className="relative w-full max-w-md">
        <div className="flex items-center justify-between">
          <KurikoLogo className="text-2xl" />
          <ScribbleShapes className="w-20" />
        </div>

        <WriteOn className="mt-14 text-3xl leading-snug">{`Let ${app === "This app" ? "this app" : app} use Kuriko as you?`}</WriteOn>

        <ul className="mt-8 space-y-3 rounded-xl border bg-card p-4 text-sm">
          <li className="flex gap-3">
            <Database className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <span>
              {app} can see your tools and read company data <strong className="font-medium">only as you</strong>, with your access.
            </span>
          </li>
          <li className="flex gap-3">
            <EyeOff className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <span>Fields your groups have masked stay masked.</span>
          </li>
          <li className="flex gap-3">
            <ShieldCheck className="mt-0.5 size-4 shrink-0 text-emerald-500" />
            <span>Every request it makes is recorded in the audit log.</span>
          </li>
        </ul>

        <div className="mt-6 flex gap-3">
          <button type="button" disabled={busy} onClick={() => decide(true)} className={buttonClass("primary", "lg", "flex-1")}>
            {busy ? "Working…" : "Allow"}
          </button>
          <button type="button" disabled={busy} onClick={() => decide(false)} className={buttonClass("outline", "lg", "flex-1")}>
            Deny
          </button>
        </div>
        {error && (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {error}
          </p>
        )}

        <details className="mt-8 text-xs text-muted-foreground">
          <summary className="cursor-pointer select-none">Details</summary>
          <p className="mt-2 break-all">
            Client: <code className="font-mono">{clientId}</code>
          </p>
          {scopes.length > 0 && (
            <p className="mt-1">
              Scopes: <code className="font-mono">{scopes.join(" ")}</code>
            </p>
          )}
        </details>
      </div>
    </main>
  );
}
