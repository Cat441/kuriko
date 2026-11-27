"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { cx } from "@/components/ui.tsx";

export interface PickerPerson {
  name: string;
  email: string;
}

/** Most people a list shows at once; typing narrows it. */
const SHOWN = 50;

const initials = (name: string) =>
  name
    .split(" ")
    .map((w) => w[0])
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase() || "?";

const hrefFor = (email: string | null) => (email ? `/admin/access?as=${encodeURIComponent(email)}` : "/admin/access");

/**
 * "View as": pick a person from a searchable list. Picking is a full page load (never a client-side
 * swap), so the page runs its own SSO check for the new view like any other admin page load.
 */
export function ViewAsPicker({ people, current }: { people: PickerPerson[]; current: string | null }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const id = useId();
  const selected = people.find((p) => p.email === current) ?? null;

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    const found = q ? people.filter((p) => p.name.toLowerCase().includes(q) || p.email.toLowerCase().includes(q)) : people;
    return found.slice(0, SHOWN);
  }, [people, query]);
  const total = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? people.filter((p) => p.name.toLowerCase().includes(q) || p.email.toLowerCase().includes(q)).length : people.length;
  }, [people, query]);
  // "Nobody" first (only while not searching), then the matches.
  const options = useMemo(() => [...(query.trim() ? [] : [null]), ...matches], [matches, query]);

  useEffect(() => {
    if (!open) return;
    input.current?.focus();
    const close = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  useEffect(() => setActive(0), [query]);
  // Block body: an effect may only return a cleanup function. (Browsers with promise-returning scroll
  // methods hand back a Promise here, which React would later call as the cleanup and crash.)
  useEffect(() => {
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const go = (email: string | null) => window.location.assign(hrefFor(email));

  function onKey(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown") setActive((i) => Math.min(i + 1, options.length - 1));
    else if (e.key === "ArrowUp") setActive((i) => Math.max(i - 1, 0));
    else if (e.key === "Enter" && options.length) go(options[active]?.email ?? null);
    else if (e.key === "Escape") setOpen(false);
    else return;
    e.preventDefault();
  }

  return (
    <div ref={root} className="relative w-full max-w-sm">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="listbox"
        aria-expanded={open}
        className="flex h-10 w-full items-center gap-2.5 rounded-lg border bg-background px-2.5 text-left text-sm transition-colors hover:border-foreground/25"
      >
        {selected ? (
          <>
            <span aria-hidden className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-[10px] font-semibold">
              {initials(selected.name)}
            </span>
            <span className="min-w-0 flex-1 truncate">
              {selected.name} <span className="text-muted-foreground">{selected.email}</span>
            </span>
          </>
        ) : (
          <span className="flex-1 text-muted-foreground">Nobody: every access group</span>
        )}
        <svg viewBox="0 0 24 24" className="size-4 shrink-0 text-muted-foreground" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="m7 15 5 5 5-5M7 9l5-5 5 5" />
        </svg>
      </button>

      {open && (
        <div className="absolute top-full right-0 left-0 z-30 mt-1.5 overflow-hidden rounded-xl border bg-card text-card-foreground shadow-lg">
          <div className="flex items-center gap-2 border-b px-3">
            <svg viewBox="0 0 24 24" className="size-4 shrink-0 text-muted-foreground" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <input
              ref={input}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onKey}
              placeholder="Search by name or email"
              role="combobox"
              aria-expanded="true"
              aria-controls={`${id}-list`}
              aria-activedescendant={options.length ? `${id}-${active}` : undefined}
              aria-autocomplete="list"
              className="h-10 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
          </div>
          <ul ref={list} id={`${id}-list`} role="listbox" aria-label="People" className="max-h-72 overflow-y-auto p-1">
            {options.map((p, i) => {
              const isCurrent = (p?.email ?? null) === (selected?.email ?? null);
              return (
                <li key={p?.email ?? "nobody"} id={`${id}-${i}`} role="option" aria-selected={i === active} data-index={i}>
                  {/* A real link too, so it can be opened in a new tab. */}
                  <a
                    href={hrefFor(p?.email ?? null)}
                    onMouseEnter={() => setActive(i)}
                    className={cx("flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm", i === active && "bg-muted")}
                  >
                    {p ? (
                      <>
                        <span aria-hidden className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-[10px] font-semibold">
                          {initials(p.name)}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{p.name}</span>
                          <span className="block truncate text-xs text-muted-foreground">{p.email}</span>
                        </span>
                      </>
                    ) : (
                      <span className="flex-1 text-muted-foreground">Nobody: every access group</span>
                    )}
                    {isCurrent && (
                      <svg viewBox="0 0 24 24" className="size-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                        <path d="M20 6 9 17l-5-5" />
                      </svg>
                    )}
                  </a>
                </li>
              );
            })}
            {!options.length && <li className="px-2 py-6 text-center text-sm text-muted-foreground">Nobody who has signed in matches.</li>}
          </ul>
          {total > matches.length && <p className="border-t px-3 py-2 text-xs text-muted-foreground">Showing {matches.length} of {total}. Keep typing to narrow it down.</p>}
        </div>
      )}
    </div>
  );
}
