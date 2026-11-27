// Planted bugs ("mutation testing") for the code behind README's rules: each target line gets one
// small change at a time (=== to !==, && to ||, < to <=, true to false, ...), the tests run, and the
// file is put back. A change the tests don't notice is a bug they'd let through, unless targets.ts
// says why it's harmless. The run fails on any unexplained survivor, and on a listed one that no
// longer happens (so the list can't quietly go stale).
//
//   node test/mutation/run.ts                 every target (needs `npm run dev:up` for integration)
//   node test/mutation/run.ts access auth     only targets with these names
//
// It edits source files while it runs, so it refuses to start if any target has uncommitted
// changes. Run it in CI, or in a worktree of its own (git worktree add ../kuriko-mutation).
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { KNOWN, TARGETS } from "./targets.ts";

const OPS: [RegExp, string][] = [
  [/ === /g, " !== "], [/ !== /g, " === "], [/ && /g, " || "], [/ \|\| /g, " && "],
  [/ < /g, " <= "], [/ > /g, " >= "], [/\btrue\b/g, "false"], [/\bfalse\b/g, "true"],
  [/if \(!/g, "if ("], [/\.some\(/g, ".every("], [/\.every\(/g, ".some("], [/ \?\? /g, " || "],
];

const only = process.argv.slice(2);
const targets = only.length ? TARGETS.filter((t) => only.some((o) => t.name === o || t.name.startsWith(`${o}-`))) : TARGETS;
if (!targets.length) throw new Error(`No targets named ${only.join(", ")}. Targets: ${TARGETS.map((t) => t.name).join(", ")}`);

const dirty = execFileSync("git", ["status", "--porcelain", "--", ...new Set(targets.map((t) => t.file))], { encoding: "utf8" }).trim();
if (dirty) throw new Error(`These have uncommitted changes, and this run edits them:\n${dirty}\nCommit them, or run it in a worktree of its own.`);

let restoring: { file: string; src: string } | null = null;
const restore = () => restoring && writeFileSync(restoring.file, restoring.src);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => (restore(), process.exit(130)));

const passes = (args: string[]) => spawnSync(process.execPath, ["--test", ...args], { stdio: "ignore", timeout: 300_000 }).status === 0;

// The tests must pass as the code stands, or every planted bug would look caught (a stack that
// isn't up fails every integration test).
for (const t of targets) {
  if (!passes(t.unit)) throw new Error(`${t.name}: its unit tests fail before anything is planted. Fix them first.`);
  if (t.integration && !passes(["--test-concurrency=1", ...t.integration])) throw new Error(`${t.name}: its integration tests fail before anything is planted. Is the stack up (npm run dev:up)?`);
}

interface Survivor { target: string; file: string; line: number; code: string; op: string }
const survivors: Survivor[] = [];
let planted = 0;
for (const t of targets) {
  const src = readFileSync(t.file, "utf8");
  restoring = { file: t.file, src };
  const lines = src.split("\n");
  const inRange = (n: number) => !t.lines || t.lines.some(([a, b]) => n >= a && n <= b);
  try {
    lines.forEach((text, i) => {
      const s = text.trim();
      if (!inRange(i + 1) || s.startsWith("//") || s.startsWith("*") || s.startsWith("import ") || /^(export )?type /.test(s)) return;
      for (const [re, rep] of OPS)
        for (const m of text.matchAll(re)) {
          const mutated = [...lines];
          mutated[i] = text.slice(0, m.index) + rep + text.slice(m.index! + m[0].length);
          writeFileSync(t.file, mutated.join("\n"));
          planted++;
          const caught = !passes(t.unit) || (!!t.integration && !passes(["--test-concurrency=1", ...t.integration]));
          if (!caught) survivors.push({ target: t.name, file: t.file, line: i + 1, code: s, op: `${m[0].trim()} -> ${rep.trim()}` });
        }
    });
  } finally {
    restore();
    restoring = null;
  }
  console.error(`${t.name}: done`);
}

const known = (s: Survivor) => KNOWN.find((k) => k.target === s.target && s.code.includes(k.code) && k.op === s.op);
const unexplained = survivors.filter((s) => !known(s));
const ran = new Set(targets.map((t) => t.name));
const stale = KNOWN.filter((k) => ran.has(k.target) && !survivors.some((s) => known(s) === k));

console.log(`${planted} bugs planted, ${planted - survivors.length} caught, ${survivors.length - unexplained.length} known to be harmless or accepted.`);
for (const s of unexplained) console.log(`NOT CAUGHT  ${s.file}:${s.line}  [${s.op}]  ${s.code.slice(0, 140)}`);
for (const k of stale) console.log(`NO LONGER SURVIVES (remove it from targets.ts)  ${k.target}  [${k.op}]  ${k.code}`);
if (unexplained.length || stale.length) process.exitCode = 1;
