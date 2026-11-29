"use client";
import { useState } from "react";
import { buttonClass } from "@/components/ui.tsx";

type Action = "archive" | "restore";

/** The gateway does it, as the admin clicking. Afterwards the page loads again (through its own SSO check). */
async function act(tool: string, action: Action): Promise<string | null> {
  const r = await fetch("/admin/tools/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool, action }) });
  const out = (await r.json().catch(() => ({}))) as { error?: string };
  if (!r.ok) return out.error ?? "That didn't work. Try again.";
  window.location.assign("/admin/tools");
  return null;
}

/** Archive or restore a tool, and export its records. */
export function ToolActions({ tool, status }: { tool: string; status: "active" | "archived" }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function run(action: Action) {
    setBusy(true);
    setError(undefined);
    const e = await act(tool, action);
    if (e) (setError(e), setBusy(false));
  }

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" disabled={busy} onClick={() => void run(status === "active" ? "archive" : "restore")} className={buttonClass("outline", "sm")}>
          {status === "active" ? "Archive" : "Restore"}
        </button>
        <a href={`/admin/tools/export?tool=${encodeURIComponent(tool)}`} className={buttonClass("ghost", "sm")} download>
          Export records
        </a>
      </div>
      {error && (
        <p role="alert" className="max-w-72 text-right text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
