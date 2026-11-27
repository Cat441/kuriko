"use client";

import { useState } from "react";
import { authClient } from "@/lib/auth-client.ts";
import { resumeAuthorizeUrl, safeNext } from "@/lib/oauth-resume.ts";
import { GoogleG, buttonClass } from "@/components/ui.tsx";

/** `providerId` comes from the server so one image works for every install (no build-time env). */
export function SignInButton({ providerId, provider }: { providerId: string; provider: "google" | "sso" }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function start() {
    setBusy(true);
    setError(null);
    // A failed attempt came back with ?error=; don't carry that into this one.
    const params = new URLSearchParams(window.location.search);
    params.delete("error");
    params.delete("error_description");
    const search = params.size ? `?${params}` : "";
    // If an app like Claude Code sent us here, carry on to its authorization after SSO.
    // Or, if they were opening a tool, carry on to it.
    const callbackURL = resumeAuthorizeUrl(search) ?? safeNext(params.get("next")) ?? "/";
    // Failures come back here with ?error=, keeping the OAuth context so a retry still resumes it.
    const errorCallbackURL = `/sign-in${search}`;
    // The provider id is the install's one IdP; there is no Kuriko password to fall back to.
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
