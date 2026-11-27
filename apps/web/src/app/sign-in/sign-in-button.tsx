"use client";

import { useState } from "react";
import { authClient } from "@/lib/auth-client.ts";
import { resumeAuthorizeUrl, safeNext } from "@/lib/oauth-resume.ts";
import { GoogleG, buttonClass } from "@/components/ui.tsx";

/** `providerId` comes from the server so one image works for every install (no build-time env). */
/**
 * After signing out, the identity provider still has its own session and would sign the same person
 * straight back in. `prompt` asks it to show its account chooser (Google) or its sign-in form (any
 * other OIDC provider, Keycloak locally) instead, so someone else can sign in.
 */
const PROMPT = { google: "select_account", sso: "login" } as const;

export function SignInButton({ providerId, provider, chooseAccount = false }: { providerId: string; provider: "google" | "sso"; chooseAccount?: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function start() {
    setBusy(true);
    setError(null);
    // A failed attempt came back with ?error=; don't carry that into this one.
    const params = new URLSearchParams(window.location.search);
    params.delete("error");
    params.delete("error_description");
    params.delete("signed-out");
    const search = params.size ? `?${params}` : "";
    // If an app like Claude Code sent us here, carry on to its authorization after SSO.
    // Or, if they were opening a tool, carry on to it.
    const callbackURL = resumeAuthorizeUrl(search) ?? safeNext(params.get("next")) ?? "/";
    // Failures come back here with ?error=, keeping the OAuth context so a retry still resumes it.
    const errorCallbackURL = `/sign-in${search}`;
    // The provider id is the install's one IdP; there is no Kuriko password to fall back to.
    if (chooseAccount) {
      // The sign-in client would go straight to the provider; ask for its address instead, to add prompt.
      const res = await fetch("/api/auth/sign-in/sso", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ providerId, callbackURL, errorCallbackURL }) });
      const body = (await res.json().catch(() => ({}))) as { url?: string; message?: string };
      if (res.ok && body.url) {
        const to = new URL(body.url);
        to.searchParams.set("prompt", PROMPT[provider]);
        return window.location.assign(to);
      }
      setError(body.message ?? "Sign-in failed");
      return setBusy(false);
    }
    const { error } = await authClient.signIn.sso({ providerId, callbackURL, errorCallbackURL });
    if (error) {
      setError(error.message ?? "Sign-in failed");
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" onClick={start} disabled={busy} className={buttonClass(provider === "google" ? "outline" : "primary", "lg", "mt-8 w-full")}>
        {provider === "google" && <GoogleG />}
        {busy ? "Redirecting…" : provider === "google" ? "Continue with Google" : "Continue with SSO"}
      </button>
      {error && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {error}
        </p>
      )}
    </>
  );
}
