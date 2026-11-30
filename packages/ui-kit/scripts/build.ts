// Builds the kit into dist/<version>/: kit.js, charts.js and icons.js (ES modules sharing one copy of
// React through chunks/), and LICENSES.txt for everything bundled in them. The gateway serves the
// folder at every tool's own address, under ./_kuriko/ui/<version>/.
//   npm run build -w @kuriko/ui-kit
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The kit's version, in its path. What a version serves never changes once it ships: make a new one. */
export const KIT_VERSION = "1";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, "..");
const out = join(pkg, "dist", KIT_VERSION);
/** A dependency's folder, looking up from this package as Node does (some packages export no paths). */
function packageDir(name: string) {
  for (let dir = pkg; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    if (dirname(dir) === dir) throw new Error(`Can't find ${name}: run npm ci`);
  }
}

// Kuriko's colour tokens, from the stylesheet tools have always had, so the two can't drift apart.
const uiCss = readFileSync(join(pkg, "..", "..", "apps", "gateway", "src", "ui.css"), "utf8");
const start = uiCss.indexOf(":root {");
const end = uiCss.indexOf("/* ---------- base");
if (start < 0 || end < start) throw new Error("Couldn't find the colour tokens in apps/gateway/src/ui.css (from :root { to the base section)");
const tokens = uiCss.slice(start, end).trim();
const animate = readFileSync(join(packageDir("tw-animate-css"), "dist", "tw-animate.css"), "utf8");
const theme = readFileSync(join(pkg, "src", "theme.css"), "utf8").replace("/* KURIKO_TOKENS */", tokens).replace("/* TW_ANIMATE */", animate);

// Nothing to do if nothing the build reads has changed since the last one: a start (npm run try,
// dev:gateway) then writes nothing into the repository, which kuriko-web's dev server watches.
function inputsHash() {
  const h = createHash("sha256");
  const add = (file: string) => h.update(file).update("\0").update(readFileSync(file)).update("\0");
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)])).sort();
  for (const f of walk(join(pkg, "src"))) add(f);
  for (const f of [join(here, "build.ts"), join(pkg, "package.json"), join(pkg, "..", "..", "package-lock.json"), join(pkg, "..", "..", "apps", "gateway", "src", "ui.css")]) add(f);
  return h.update(KIT_VERSION).digest("hex");
}
const inputs = inputsHash();
const builtFrom = join(pkg, "dist", `.built-from-${KIT_VERSION}`);
if (!process.env.KURIKO_KIT_RESEAL && existsSync(join(out, "kit.js")) && existsSync(builtFrom) && readFileSync(builtFrom, "utf8").trim() === inputs) {
  console.log(`ui-kit ${KIT_VERSION}: up to date`);
  process.exit(0);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const result = await build({
  absWorkingDir: pkg,
  entryPoints: { kit: "src/kit.ts", charts: "src/charts.ts", icons: "src/icons.ts" },
  outdir: out,
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  jsx: "automatic",
  chunkNames: "chunks/[name]-[hash]",
  legalComments: "none", // collected into LICENSES.txt instead
  define: { "process.env.NODE_ENV": '"production"', __KURIKO_KIT_THEME__: JSON.stringify(theme) },
  metafile: true,
  logLevel: "warning",
});

// Every package that ended up in the output, with its licence.
const packages = new Map<string, string>();
// Only what's really in the output: an index can name packages none of whose code is used.
const used = new Set(Object.values(result.metafile.outputs).flatMap((o) => Object.entries(o.inputs).filter(([, v]) => v.bytesInOutput > 0).map(([k]) => k)));
for (const input of used) {
  const m = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
  if (!m) continue;
  const name = m[1]!;
  if (packages.has(name)) continue;
  const dir = join(input.slice(0, m.index), "node_modules", name);
  const abs = join(pkg, dir);
  const meta = JSON.parse(readFileSync(join(abs, "package.json"), "utf8")) as { version: string; license?: string };
  const file = readdirSync(abs).find((f) => /^licen[cs]e(\.|$)/i.test(f));
  if (!file && !meta.license) throw new Error(`${name} names no licence and has no licence file: check it before bundling it`);
  // A few packages name their licence in package.json and ship no file: say so rather than invent one.
  const text = file ? readFileSync(join(abs, file), "utf8").trim() : `Licensed ${meta.license}, as its package.json says. The package ships no licence file.`;
  packages.set(name, `${name} ${meta.version} (${meta.license ?? "see below"})\n\n${text}`);
}
const shadcn = readFileSync(join(pkg, "src", "components", "LICENSE-shadcn.md"), "utf8").trim();
const licences = [
  "Kuriko's UI kit bundles the following, each under its own licence.",
  `shadcn/ui components (src/components, adapted)\n\n${shadcn}`,
  ...[...packages.keys()].sort().map((n) => packages.get(n)!),
].join(`\n\n${"-".repeat(72)}\n\n`);
writeFileSync(join(out, "LICENSES.txt"), licences + "\n");

// A version never changes once it ships: tools rely on it looking and working as it did. Its
// fingerprint is kept in versions/<version>.sha256. A build that differs (a dependency bump, an
// edited component) fails, rather than quietly changing every tool that uses it: make a new version.
function filesIn(dir: string, prefix = ""): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesIn(dir, join(prefix, e.name)) : [join(prefix, e.name)])).sort();
}
const hash = createHash("sha256");
for (const f of filesIn(out)) hash.update(f).update("\0").update(readFileSync(join(out, f))).update("\0");
const fingerprint = hash.digest("hex");
const recorded = join(pkg, "versions", `${KIT_VERSION}.sha256`);
let want: string | null = null;
try {
  want = readFileSync(recorded, "utf8").trim();
} catch (e) {
  if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
}
if (want !== null) {
  if (want !== fingerprint && !process.env.KURIKO_KIT_RESEAL) {
    throw new Error(
      `Kit ${KIT_VERSION} built differently from the version recorded in versions/${KIT_VERSION}.sha256 (a dependency, a component or the theme changed). ` +
        `Once a version has shipped, tools rely on it not changing: make version ${Number(KIT_VERSION) + 1} instead. ` +
        `Before it has shipped, record the new build with KURIKO_KIT_RESEAL=1 npm run build -w @kuriko/ui-kit.`,
    );
  }
}
if (want === null || process.env.KURIKO_KIT_RESEAL) {
  mkdirSync(dirname(recorded), { recursive: true });
  // A first recording never replaces one made since it was read; a reseal replaces it on purpose.
  writeFileSync(recorded, fingerprint + "\n", { flag: want === null ? "wx" : "w" });
}

writeFileSync(builtFrom, inputs + "\n");

const sizes = Object.entries(result.metafile.outputs).map(([f, o]) => `${f.replace(`${pkg}/`, "").replace(/^dist\//, "")} ${(o.bytes / 1024).toFixed(0)} KB`);
console.log(`ui-kit ${KIT_VERSION}: ${sizes.join(", ")}; ${packages.size} packages in LICENSES.txt`);
if (!existsSync(join(out, "kit.js"))) throw new Error("kit.js wasn't written");
