"use client";
import { useState } from "react";
import { buttonClass } from "@/components/ui.tsx";

/** Approve or turn down one review. The gateway does the change, as the admin clicking. */
export function Decide({ tool, review }: { tool: string; review: string }) {
  const [note, setNote] = useState("");
  const [state, setState] = useState<{ busy?: boolean; done?: string; error?: string }>({});

  async function decide(decision: "approve" | "reject") {
    setState({ busy: true });
    const r = await fetch("/admin/reviews/decide", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool, review, decision, note }) });
    const out = (await r.json().catch(() => ({}))) as { status?: string; error?: string };
    setState(r.ok ? { done: out.status === "approved" ? "Approved: it's live for everyone now." : "Turned down. The owner sees your note." } : { error: out.error ?? "That didn't work. Try again." });
  }

  if (state.done) return <p className="mt-4 text-sm text-muted-foreground">{state.done}</p>;
  return (
    <div className="mt-4 space-y-2">
      <label className="block text-xs text-muted-foreground" htmlFor={`note-${review}`}>
        Note for the owner (optional)
      </label>
      <textarea id={`note-${review}`} value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} rows={2} className="w-full rounded-lg border bg-background px-3 py-2 text-sm" />
      <div className="flex gap-2">
        <button type="button" disabled={state.busy} onClick={() => void decide("approve")} className={buttonClass("primary")}>
          Approve
        </button>
        <button type="button" disabled={state.busy} onClick={() => void decide("reject")} className={buttonClass("outline")}>
          Turn down
        </button>
      </div>
      {state.error && (
        <p role="alert" className="text-sm text-destructive">
          {state.error}
        </p>
      )}
    </div>
  );
}
