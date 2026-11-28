"use client";
import { useState } from "react";
import { buttonClass } from "@/components/ui.tsx";

/** Restores one of your archived tools, through the gateway, as you. */
export function RestoreTool({ tool }: { tool: string }) {
  const [state, setState] = useState<{ busy?: boolean; error?: string }>({});
  return (
    <div className="flex shrink-0 flex-col items-end gap-1">
      <button
        type="button"
        disabled={state.busy}
        className={buttonClass("outline", "sm")}
        onClick={async () => {
          setState({ busy: true });
          const r = await fetch(`/tools/${tool}/action`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "restore" }) });
          if (r.ok) return window.location.assign(`/tools/${tool}`);
          setState({ error: ((await r.json().catch(() => ({}))) as { error?: string }).error ?? "That didn't work. Try again." });
        }}
      >
        Restore
      </button>
      {state.error && (
        <p role="alert" className="text-xs text-destructive">
          {state.error}
        </p>
      )}
    </div>
  );
}
