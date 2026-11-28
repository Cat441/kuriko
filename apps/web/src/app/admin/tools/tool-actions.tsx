"use client";
import { useState } from "react";
import { buttonClass } from "@/components/ui.tsx";

type Action = "archive" | "restore" | "delete" | "undelete";
type State = { busy?: boolean; error?: string };

/** The gateway does it, as the admin clicking. Afterwards the page loads again (through its own SSO check). */
async function act(tool: string, action: Action, confirm?: string): Promise<string | null> {
  const r = await fetch("/admin/tools/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool, action, confirm }) });
  const out = (await r.json().catch(() => ({}))) as { error?: string };
  if (!r.ok) return out.error ?? "That didn't work. Try again.";
  window.location.assign("/admin/tools");
  return null;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What an admin can do with a tool in each state; deleting asks for its id first. */
export function ToolActions({ tool, name, status, footprint }: { tool: string; name: string; status: "active" | "archived" | "deleted"; footprint: { records: number; deploys: number; issues: number } }) {
  const [state, setState] = useState<State>({});
  const [deleting, setDeleting] = useState(false);
  const [typed, setTyped] = useState("");

  async function run(action: Action, confirm?: string) {
    setState({ busy: true });
    const error = await act(tool, action, confirm);
    if (error) setState({ error });
  }

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap justify-end gap-2">
        {status === "deleted" ? (
          <button type="button" disabled={state.busy} onClick={() => void run("undelete")} className={buttonClass("outline", "sm")}>
            Undo delete
          </button>
        ) : (
          <button type="button" disabled={state.busy} onClick={() => void run(status === "active" ? "archive" : "restore")} className={buttonClass("outline", "sm")}>
            {status === "active" ? "Archive" : "Restore"}
          </button>
        )}
        <a href={`/admin/tools/export?tool=${encodeURIComponent(tool)}`} className={buttonClass("ghost", "sm")} download>
          Export records
        </a>
        {status !== "deleted" && !deleting && (
          <button type="button" disabled={state.busy} onClick={() => setDeleting(true)} className={buttonClass("ghost", "sm", "text-destructive")}>
            Delete
          </button>
        )}
      </div>
      {deleting && (
        <div className="w-72 rounded-lg border border-destructive/40 p-3 text-left">
          <p className="text-sm">
            Deleting <span className="font-medium">{name}</span> closes it to everyone now. The next <span className="font-mono text-xs">kuriko tools cleanup</span> (or{" "}
            <span className="font-mono text-xs">kuriko upgrade</span>) removes it for good: {plural(footprint.records, "record")}, {plural(footprint.deploys, "deploy")},{" "}
            {plural(footprint.issues, "request and bug report")}, and its revisions, images and source in your cloud. Until then you can undo it.
          </p>
          <label className="mt-3 block text-xs text-muted-foreground" htmlFor={`confirm-${tool}`}>
            Type <span className="font-mono">{tool}</span> to delete it
          </label>
          <input
            id={`confirm-${tool}`}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            className="mt-1 w-full rounded-md border bg-background px-2 py-1.5 font-mono text-sm"
          />
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              disabled={state.busy || typed !== tool}
              onClick={() => void run("delete", typed)}
              className={buttonClass("outline", "sm", "border-destructive text-destructive hover:bg-destructive/10")}
            >
              Delete
            </button>
            <button type="button" disabled={state.busy} onClick={() => (setDeleting(false), setTyped(""))} className={buttonClass("outline", "sm")}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {state.error && (
        <p role="alert" className="max-w-72 text-right text-sm text-destructive">
          {state.error}
        </p>
      )}
    </div>
  );
}
