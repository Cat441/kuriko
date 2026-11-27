"use client";

import { useState } from "react";
import { Check, Copy } from "./ui.tsx";

/** A shell command (or, with `prompt` off, a URL or config file) with a copy button. */
export function CopyCommand({ command, prompt = true }: { command: string; prompt?: boolean }) {
  const multiline = command.includes("\n");
  const [copied, setCopied] = useState(false);
  async function copy() {
    await navigator.clipboard.writeText(command);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }
  return (
    <div className={`flex ${multiline ? "items-start" : "items-center"} gap-2 rounded-lg border bg-muted/50 py-1.5 pr-1.5 pl-3 font-mono text-xs`}>
      {prompt && <span className="text-muted-foreground select-none">$</span>}
      <code className={`min-w-0 flex-1 overflow-x-auto ${multiline ? "py-1 whitespace-pre" : "whitespace-nowrap"}`}>{command}</code>
      <button
        type="button"
        onClick={copy}
        aria-label={copied ? "Copied" : prompt ? "Copy command" : "Copy"}
        className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
      >
        {copied ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
      </button>
    </div>
  );
}
