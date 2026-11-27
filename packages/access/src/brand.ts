// Kuriko's look for pages that aren't React: the connect page kuriko-web serves and the pages the
// gateway shows after a connect. Both run under a strict CSP (no scripts of their own, no outside
// fonts or images), so this is plain HTML and inline SVG with styles in a <style> tag. Also the
// data source logos, so the home page and these pages draw the same ones. Pure: no I/O.
// Imported as @kuriko/access/brand, never from the package's index, so the CLI doesn't bundle
// thousands of logos it never shows.

import logos from "@iconify-json/logos/icons.json" with { type: "json" };
import * as simpleIcons from "simple-icons";

export const KURIKO_COLORS = { circle: "#ff2e88", triangle: "#ff8a00", square: "#2f5bff" } as const;

export interface SourceRef {
  id: string;
  name: string;
  kind: string;
  /** An API source's base_url: its host is the best clue to the service. */
  baseUrl?: string;
}

/**
 * A logo ready to draw: a whole <svg>, for a tile in the page's own colours. Anything near-black in
 * it is drawn in currentColor, so it follows the page's text colour (white in dark mode).
 */
export interface SourceMark {
  svg: string;
}

// Full-colour logos (Iconify's "logos", from gilbarbara/logos) first, then Simple Icons' one-colour
// marks for what that set lacks. Both CC0. The logos stay their makers' trademarks: they're here to
// say which service a source is, nothing more.
const LOGOS = logos as { icons: Record<string, { body: string; width?: number; height?: number }>; width?: number; height?: number };
let SIMPLE: Map<string, { hex: string; path: string }> | null = null;
const simple = () =>
  (SIMPLE ??= new Map(
    Object.values(simpleIcons as Record<string, { slug?: string; hex?: string; path?: string }>)
      .filter((i): i is { slug: string; hex: string; path: string } => !!i?.slug && !!i.path)
      .map((i) => [i.slug, { hex: i.hex, path: i.path }]),
  ));

// Databases, by kind. Only the home page's data access list needs these: connecting your own account
// is for per-person sources, which are API sources only, so the connect pages never show a database.
const KIND: Record<string, string[]> ={ postgres: ["postgresql"], bigquery: ["google-bigquery", "googlebigquery"], snowflake: ["snowflake"] };
// Labels that say nothing about whose API it is.
const GENERIC = new Set(["api", "apis", "www", "app", "apps", "rest", "gateway", "graph", "graphql", "v1", "v2", "v3", "eu", "us", "prod"]);
const SECOND_LEVEL = new Set(["co", "com", "org", "net", "gov", "ac"]);

/** The service a URL's host names: api.github.com -> github, api.acme.co.uk -> acme. */
function hostBrand(url: string): string | null {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return null;
  }
  const labels = host.split(".").filter((l) => l && !GENERIC.has(l));
  if (labels.length < 2) return labels[0] ?? null;
  const tld = labels.length >= 3 && SECOND_LEVEL.has(labels.at(-2)!) ? 2 : 1;
  return labels.at(-1 - tld) ?? null;
}

const slugs = (s: string) => {
  const words = s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
  return words.length ? [words.join("-"), words.join("")] : [];
};

/** What to look a source's logo up as, best first. Whole names only: "Linear regression" isn't Linear. */
function candidates(s: SourceRef): string[] {
  return [
    ...(KIND[s.kind] ?? []),
    ...(s.kind === "api" && s.baseUrl ? [hostBrand(s.baseUrl)].filter((x): x is string => !!x) : []),
    ...slugs(s.name),
    ...slugs(s.id),
  ];
}

function logo(name: string): SourceMark | null {
  for (const key of [`${name}-icon`, name]) {
    const i = LOGOS.icons[key];
    if (!i) continue;
    const w = i.width ?? LOGOS.width ?? 256;
    const h = i.height ?? LOGOS.height ?? 256;
    if (w / h > 1.6) continue; // a wordmark: unreadable on a small tile
    return { svg: `<svg viewBox="0 0 ${w} ${h}" fill="currentColor" aria-hidden="true">${followText(i.body)}</svg>` };
  }
  const si = simple().get(name) ?? simple().get(name.replace(/-/g, ""));
  if (!si) return null;
  // One-colour marks in their brand colour, unless it's too dark to see on a dark page.
  const fill = luminance(si.hex) < 0.05 ? "currentColor" : `#${si.hex}`;
  return { svg: `<svg viewBox="0 0 24 24" fill="${fill}" aria-hidden="true"><path d="${si.path}"/></svg>` };
}

/**
 * Near-black in a logo becomes currentColor (unfilled shapes already are: the <svg> says so). In a
 * black-and-white logo (Notion's page), white becomes see-through too, so the logo inverts cleanly
 * on a dark tile instead of turning into a white block. Colourful logos keep their whites.
 */
function followText(body: string) {
  const HEX = /#([0-9a-f]{6}|[0-9a-f]{3})\b/gi;
  const lum = (hex: string) => luminance(hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex);
  const colours = [...body.matchAll(HEX)].map((m) => lum(m[1]!));
  // A shape with no fill is drawn black (now currentColor): it counts as black too.
  const unfilled = /<(path|circle|rect|ellipse|polygon)\b(?![^>]*\bfill=)[^>]*>/i.test(body);
  const blackAndWhite = unfilled || /(["':\s])black\b/i.test(body) || colours.some((l) => l < 0.02);
  const twoTone = blackAndWhite && colours.every((l) => l < 0.02 || l > 0.9);
  return body
    .replace(HEX, (m, hex: string) => (lum(hex) < 0.02 ? "currentColor" : twoTone && lum(hex) > 0.9 ? "transparent" : m))
    .replace(/(["':\s])black\b/gi, "$1currentColor");
}

function luminance(hex: string) {
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

const found = new Map<string, SourceMark | null>();

/** The logo for a data source, if one can be found: by its kind, its API's host, then its name. */
export function sourceMark(s: SourceRef): SourceMark | null {
  const key = JSON.stringify([s.kind, s.baseUrl, s.name, s.id]);
  if (!found.has(key)) found.set(key, candidates(s).reduce<SourceMark | null>((m, c) => m ?? logo(c), null));
  return found.get(key)!;
}

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// ------------------------------------------------------------------------------------------ pages

const MARK_SVG = (cls = "") =>
  `<svg class="${cls}" viewBox="11 8.6 42 45.4" aria-hidden="true"><rect x="30.5" y="31.59" width="22" height="22" rx="2.5" fill="${KURIKO_COLORS.square}"/><circle cx="20" cy="45.09" r="8.5" fill="${KURIKO_COLORS.circle}"/><path d="M13.5 37.17 L38.48 26.91 L17.11 10.41 Z" fill="${KURIKO_COLORS.triangle}" stroke="${KURIKO_COLORS.triangle}" stroke-width="2.4" stroke-linejoin="round"/></svg>`;

const ICON = {
  lock: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`,
  check: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`,
  x: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>`,
  unplug: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m19 5 3-3M2 22l3-3M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4ZM7.5 13.5 10 11M10.5 16.5 13 14M12 6l6 6 2.3-2.3a2.4 2.4 0 0 0 0-3.4l-2.6-2.6a2.4 2.4 0 0 0-3.4 0Z"/></svg>`,
  db: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5M3 12a9 3 0 0 0 18 0"/></svg>`,
};

export type FlowState = "connect" | "connected" | "failed";

/**
 * The picture at the top of a connect page: your account at the source, Kuriko in the middle, your
 * tools on the right. The first link is locked while connecting, green once connected, cut if not.
 */
export function connectFlow(source: SourceRef, state: FlowState): string {
  const m = sourceMark(source);
  const src = `<div class="tile plain${m ? " logo" : ""}">${m ? m.svg : ICON.db}</div>`;
  const badge = state === "connected" ? ICON.check : state === "failed" ? ICON.x : ICON.lock;
  const tools = `<div class="tile plain"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="8" height="8" rx="2" fill="${KURIKO_COLORS.square}"/><rect x="13" y="3" width="8" height="8" rx="4" fill="${KURIKO_COLORS.circle}"/><rect x="3" y="13" width="8" height="8" rx="2" fill="currentColor" opacity=".25"/><path d="M17 13.5 21 20.5 13 20.5Z" fill="${KURIKO_COLORS.triangle}" stroke="${KURIKO_COLORS.triangle}" stroke-width="1.2" stroke-linejoin="round"/></svg></div>`;
  return `<div class="flow ${state}" role="img" aria-label="${escapeHtml(`Your ${source.name} account, through Kuriko, to your tools`)}">
<figure><div class="slot">${src}</div><figcaption>Your ${escapeHtml(source.name)}</figcaption></figure>
<div class="wire first"><span class="badge">${badge}</span></div>
<figure><div class="slot"><div class="tile kuriko">${MARK_SVG()}</div></div><figcaption>Kuriko</figcaption></figure>
<div class="wire"></div>
<figure><div class="slot">${tools}</div><figcaption>Your tools</figcaption></figure>
</div>`;
}

const CSS = `
:root{color-scheme:light dark;--bg:#fbfbfa;--card:#fff;--fg:#18181b;--muted:#6b6b73;--line:#e7e6e3;--wire:#c9c8c4;--ok:#10b981;--bad:#ef4444;--btn:#18181b;--btn-fg:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#0e0e10;--card:#17171a;--fg:#f4f4f5;--muted:#a1a1aa;--line:#2a2a2f;--wire:#3f3f46;--btn:#f4f4f5;--btn-fg:#18181b}}
*{box-sizing:border-box}
body{font:15px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--fg);min-height:100vh;margin:0;display:grid;place-items:center;padding:48px 16px;overflow-x:hidden;position:relative}
body::before{content:"";position:fixed;inset:0;background-image:radial-gradient(color-mix(in srgb,var(--fg) 14%,transparent) 1px,transparent 1.2px);background-size:22px 22px;mask-image:radial-gradient(ellipse 60% 55% at 50% 40%,#000,transparent);pointer-events:none}
.shapes{position:fixed;inset:0;pointer-events:none;overflow:hidden}
.shapes svg{position:absolute;width:var(--s);height:var(--s);animation:float 9s ease-in-out infinite;animation-delay:var(--d,0s);opacity:.9}
@keyframes float{50%{transform:translateY(-10px) rotate(var(--r,6deg))}}
main{position:relative;width:100%;max-width:27rem}
.logo{display:flex;align-items:flex-end;justify-content:center;gap:.24em;font-weight:650;letter-spacing:-.04em;font-size:22px;margin-bottom:22px}
.logo svg{height:1.12em;width:auto;position:relative;top:-.12em}
.logo span{line-height:1}
.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:28px;box-shadow:0 1px 2px rgb(0 0 0/.04),0 12px 32px -12px rgb(0 0 0/.12)}
h1{font-size:1.3rem;line-height:1.3;letter-spacing:-.02em;margin:22px 0 8px;text-align:center}
.lead{margin:0 0 18px;color:var(--muted);text-align:center;text-wrap:pretty}
ul{list-style:none;margin:0 0 22px;padding:16px 0 0;border-top:1px solid var(--line);display:grid;gap:10px}
li{display:flex;gap:10px;color:var(--muted);font-size:14px}
li svg{flex:none;width:16px;height:16px;margin-top:3px;color:var(--ok)}
li b{color:var(--fg);font-weight:600}
button,.btn{display:block;width:100%;font:600 15px/1 inherit;font-family:inherit;background:var(--btn);color:var(--btn-fg);border:0;border-radius:10px;padding:13px 16px;cursor:pointer;text-align:center;text-decoration:none}
button:hover,.btn:hover{opacity:.9}
button:focus-visible,.btn:focus-visible{outline:2px solid ${KURIKO_COLORS.square};outline-offset:2px}
.who{font-size:13px;color:var(--muted);margin:14px 0 0;text-align:center}
.flow{display:flex;align-items:flex-start;justify-content:center;gap:0;padding:6px 0 2px}
figure{margin:0;display:flex;flex-direction:column;align-items:center;gap:8px;width:76px}
figcaption{font-size:12px;color:var(--muted);text-align:center;line-height:1.25}
.slot{height:60px;display:grid;place-items:center}
.tile{width:52px;height:52px;border-radius:14px;display:grid;place-items:center;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--fg) 12%,transparent)}
.tile svg{width:26px;height:26px}
.tile.plain{background:color-mix(in srgb,var(--fg) 6%,var(--card));color:var(--muted)}
.tile.logo{color:var(--fg)}
.tile.kuriko{background:var(--card);box-shadow:inset 0 0 0 1px var(--line),0 6px 18px -6px rgb(0 0 0/.25);width:60px;height:60px;border-radius:16px}
.tile.kuriko svg{width:34px;height:34px}
.wire{flex:1;min-width:28px;height:2px;margin-top:29px;position:relative;background:repeating-linear-gradient(90deg,var(--wire) 0 6px,transparent 6px 11px);background-size:11px 2px;animation:flow 0.9s linear infinite}
@keyframes flow{to{background-position:11px 0}}
.badge{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:24px;height:24px;border-radius:999px;display:grid;place-items:center;background:var(--card);box-shadow:0 0 0 1px var(--line);color:var(--muted)}
.badge svg{width:12px;height:12px}
.connected .wire{background:var(--ok);animation:none}
.connected .badge{background:var(--ok);color:#fff;box-shadow:0 0 0 4px color-mix(in srgb,var(--ok) 22%,transparent)}
.failed .wire{animation:none}
.failed .wire.first{background:linear-gradient(90deg,var(--wire) 0 38%,transparent 38% 62%,var(--wire) 62%)}
.failed .badge{color:var(--bad)}
@media (prefers-reduced-motion:reduce){.wire,.shapes svg{animation:none}}
@media (max-width:380px){.card{padding:22px 18px}figure{width:64px}}
`;

// The three shapes, scattered round the page as on Kuriko's other pages.
const SHAPES = `<div class="shapes" aria-hidden="true">
<svg viewBox="0 0 100 100" style="--s:120px;left:max(-30px,calc(50% - 400px));top:12%;--r:-8deg"><circle cx="50" cy="50" r="46" fill="${KURIKO_COLORS.circle}"/></svg>
<svg viewBox="0 0 100 100" style="--s:110px;right:max(-34px,calc(50% - 410px));top:8%;--d:-3s;--r:10deg;transform:rotate(14deg)"><path d="M50 8 94 88 6 88Z" fill="${KURIKO_COLORS.triangle}" stroke="${KURIKO_COLORS.triangle}" stroke-width="8" stroke-linejoin="round"/></svg>
<svg viewBox="0 0 100 100" style="--s:96px;right:max(-24px,calc(50% - 380px));bottom:10%;--d:-6s;--r:-12deg;transform:rotate(-12deg)"><rect x="6" y="6" width="88" height="88" rx="12" fill="${KURIKO_COLORS.square}"/></svg>
</div>`;

/**
 * A whole page in Kuriko's style. `body` is trusted HTML (escape anything from outside with
 * escapeHtml); `flow` draws the connect picture above it; `script` is for the gateway's
 * close-the-window note, under its own CSP.
 */
export function brandPage(o: { title: string; flow?: string; body: string; script?: string }): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="strict-origin"><title>${escapeHtml(o.title)} · Kuriko</title><style>${CSS}</style></head>
<body>${SHAPES}<main><div class="logo">${MARK_SVG()}<span>kuriko</span></div><div class="card">${o.flow ?? ""}${o.body}</div></main>${o.script ?? ""}</body></html>`;
}

export const pageIcons = ICON;
