import { sourceMark, type SourceRef } from "@kuriko/access/brand";
import { Database, cx } from "./ui.tsx";

// A data source's logo on a tile; the same lookup the connect pages use. Server-only: the logo
// sets are large and never need to reach the browser.

export function SourceMark({ source, className }: { source: SourceRef; className?: string }) {
  const m = sourceMark(source);
  return (
    <span
      aria-hidden
      className={cx(
        // The page's own colours for every source: logos follow light and dark like the rest.
        "flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted ring-1 ring-black/5 dark:ring-white/10 [&_svg]:size-[18px]",
        m ? "text-foreground" : "text-muted-foreground",
        className,
      )}
      // Markup from the bundled logo sets, never from a source's settings.
      dangerouslySetInnerHTML={m ? { __html: m.svg } : undefined}
    >
      {m ? undefined : <Database className="size-4" />}
    </span>
  );
}
