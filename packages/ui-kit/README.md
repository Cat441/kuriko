# Kuriko's UI kit

What tool pages import from their own address, `./_kuriko/ui/1/`, with no build step:

- `kit.js`: React (hooks, `createRoot`, `createPortal`), `html` (htm: JSX-like markup), `render()`,
  `cn`, `toast`, and the [shadcn/ui](https://ui.shadcn.com) components in `src/components`, themed
  as Kuriko. It also compiles Tailwind in the page (`@tailwindcss/browser`), with Kuriko's tokens
  from `apps/gateway/src/ui.css`.
- `charts.js`: shadcn's chart and all of Recharts.
- `icons.js`: every Lucide icon.
- `LICENSES.txt`: the licence of everything bundled.

The gateway serves `dist/` (`apps/gateway/src/ui-kit.ts`). Its image builds it; `npm run try` and
`npm run dev:gateway` build it locally (`npm run build:ui-kit`). Claude learns the kit from the MCP
server's instructions (`apps/gateway/src/server.ts`).

## Versions never change

Tools import a version by path, and rely on it looking and working as it did when they were built.
So once a version ships in a release, its files never change. The build fingerprints its output in
`versions/<version>.sha256` and fails if a build differs, for example after a dependency update or
an edited component.

- **Before a version has shipped,** accept a new build with
  `KURIKO_KIT_RESEAL=1 npm run build -w @kuriko/ui-kit`, and commit the new fingerprint.
- **After it has shipped,** make the next version instead (`KIT_VERSION` in `scripts/build.ts`), and
  keep serving the old one. Old versions aren't kept yet: that has to be solved before version 2.

**One exception:** version 1 was resealed after it shipped, to take its fonts from the gateway
(`./_kuriko/fonts/`) instead of Google Fonts
([#22](https://github.com/UseKuriko/kuriko/issues/22)). It was a one-off: it doesn't make later
changes to a shipped version fine.

## The components

`src/components` is shadcn's `new-york-v4` registry (ui.shadcn.com/r/styles/new-york-v4/<name>.json),
with these changes: imports point at local files, each Lucide icon is imported from its own file (so
pages that don't use `icons.js` don't load every icon), toasts follow `<html data-theme>`, and charts
use Kuriko's `data-theme="dark"` for dark mode. shadcn's licence is `src/components/LICENSE-shadcn.md`.
