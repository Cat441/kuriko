import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { stripVTControlCharacters, styleText } from "node:util";

export const bold = (s: string) => styleText("bold", s);
export const dim = (s: string) => styleText("dim", s);
export const red = (s: string) => styleText("red", s);
export const green = (s: string) => styleText("green", s);

export const yellow = (s: string) => styleText("yellow", s);
const cyan = (s: string) => styleText("cyan", s);

// ---------------------------------------------------------------- the status line
// One line at the bottom saying what's happening now (and what's running in the background), with
// elapsed time, so a long wait never looks like a hang. Everything else printed goes through out(),
// which clears the line, prints, and redraws it. Only on a terminal; piped output gets plain lines.

const FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
let current: { text: string; start: number } | null = null;
let background: (() => string | null) | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let frame = 0;
let paused = false;
/** Whether the status line is on screen now: only then is there anything of ours to clear. */
let drawn = false;
const tty = () => process.stdout.isTTY === true;

export function elapsed(since: number) {
  const s = Math.floor((Date.now() - since) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

function statusLine(): string | null {
  const parts = [current && `${current.text} ${dim(elapsed(current.start))}`, background?.() && dim(background()!)].filter((p): p is string => !!p);
  if (!parts.length) return null;
  const width = (process.stdout.columns || 80) - 1;
  const full = `${cyan(FRAMES[frame]!)} ${parts.join(dim("  ·  "))}`;
  if (stripVTControlCharacters(full).length <= width) return full;
  // A wrapped line can't be redrawn in place, so it must fit: drop to plain text, cut to the width.
  return stripVTControlCharacters(full).slice(0, width);
}

function clearLine() {
  // Never clear a line we didn't draw: it may be another program's prompt (e.g. gcloud asking for a password).
  if (tty() && drawn) process.stdout.write("\r\x1b[2K");
  drawn = false;
}
function draw() {
  if (!tty() || paused) return;
  clearLine();
  const line = statusLine();
  if (line) {
    process.stdout.write(line);
    drawn = true;
  }
}
function tick() {
  if (timer || !tty()) return;
  timer = setInterval(() => {
    frame = (frame + 1) % FRAMES.length;
    draw();
  }, 100);
  timer.unref();
}

/** Also receives every line printed, without colour (for Kuriko's provisioner, which has no terminal). */
let listener: ((line: string) => void) | null = null;
export const onOutput = (fn: ((line: string) => void) | null) => (listener = fn);

function out(s: string) {
  clearLine();
  console.log(s);
  listener?.(stripVTControlCharacters(s));
  draw();
}

/** Runs `fn` with `text` on the status line; the line goes back to what it was afterwards. */
export async function spinning<T>(text: string, fn: () => Promise<T>): Promise<T> {
  const before = current;
  current = { text, start: Date.now() };
  listener?.(`  … ${stripVTControlCharacters(text)}`);
  tick();
  draw();
  try {
    return await fn();
  } finally {
    current = before;
    clearLine();
    draw();
  }
}

/** Something running alongside whatever is in the foreground, shown after it on the status line. */
export function setBackground(status: (() => string | null) | null) {
  background = status;
  tick();
  draw();
}

/** No status line while the admin is typing an answer, or another program has the terminal. */
export async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  paused = true;
  clearLine();
  try {
    return await fn();
  } finally {
    paused = false;
    draw();
  }
}

export const say = (s = "") => out(s);
export const step = (s: string) => out(`\n${bold("→")} ${s}`);
export const done = (s: string) => out(`  ${green("✓")} ${s}`);
export const warn = (s: string) => out(`  ${yellow("!")} ${s}`);

function needTty() {
  if (!process.stdin.isTTY) throw new Error("This needs answers typed at a terminal; run it in your own terminal, not through a pipe.");
}

/** A question with an optional default, shown in brackets and used when the answer is empty. */
export async function ask(question: string, fallback?: string): Promise<string> {
  needTty();
  return quiet(async () => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = (await rl.question(fallback ? `${question} ${dim(`[${fallback}]`)} ` : `${question} `)).trim();
      return answer || fallback || "";
    } finally {
      rl.close();
    }
  });
}

export async function confirm(question: string, fallback = false): Promise<boolean> {
  const a = (await ask(`${question} ${dim(fallback ? "[Y/n]" : "[y/N]")}`)).toLowerCase();
  return a ? a === "y" || a === "yes" : fallback;
}

/** Typed input that is never echoed (secrets go from here straight to the secret manager). */
export async function askSecret(question: string): Promise<string> {
  needTty();
  return quiet(() => readHidden(question));
}

async function readHidden(question: string): Promise<string> {
  let muted = false;
  const output = new Writable({
    write(chunk, _enc, cb) {
      if (!muted) process.stdout.write(chunk);
      cb();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  try {
    const pending = rl.question(`${question} `);
    muted = true;
    const answer = await pending;
    process.stdout.write("\n");
    return answer.trim();
  } finally {
    rl.close();
  }
}

export interface Option<T> {
  label: string;
  value: T;
  /** Shown dimmed after the label. */
  hint?: string;
  /** Shown but can't be picked (e.g. "coming soon"). */
  disabled?: boolean;
}

/**
 * A menu picked with the arrow keys (or j/k, or the option's number) and Enter. Disabled options
 * are shown dimmed and skipped. Once answered, it collapses to the question and the answer.
 */
export async function select<T>(question: string, options: Option<T>[]): Promise<T> {
  needTty();
  const enabled = options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);
  if (!enabled.length) throw new Error(`Nothing to choose for: ${question}`);
  return quiet(
    () =>
      new Promise<T>((resolve) => {
        const stdin = process.stdin;
        const wasRaw = stdin.isRaw;
        let at = enabled[0]!;
        const line = (o: Option<T>, i: number) => {
          const label = o.disabled ? dim(o.label) : i === at ? bold(o.label) : o.label;
          return `${i === at ? cyan("  ›") : "   "} ${label}${o.hint ? ` ${dim(o.hint)}` : ""}`;
        };
        const render = (first: boolean) => {
          if (!first) process.stdout.write(`\x1b[${options.length}A`);
          for (const [i, o] of options.entries()) process.stdout.write(`\r\x1b[2K${line(o, i)}\n`);
        };
        const move = (dir: 1 | -1) => {
          const k = enabled.indexOf(at);
          at = enabled[(k + dir + enabled.length) % enabled.length]!;
          render(false);
        };
        const finish = () => {
          stdin.off("keypress", onKey);
          stdin.setRawMode(wasRaw);
          stdin.pause();
          // Replace the menu with the answer.
          process.stdout.write(`\x1b[${options.length + 1}A\r\x1b[J${question} ${cyan(options[at]!.label)}\n`);
          resolve(options[at]!.value);
        };
        const onKey = (str: string | undefined, key: { name?: string; ctrl?: boolean } = {}) => {
          if (key.ctrl && key.name === "c") {
            stdin.setRawMode(wasRaw);
            process.stdout.write("\n");
            process.kill(process.pid, "SIGINT");
            return;
          }
          if (key.name === "up" || key.name === "k") move(-1);
          else if (key.name === "down" || key.name === "j" || key.name === "tab") move(1);
          else if (key.name === "return" || key.name === "enter") finish();
          else if (str && /^[1-9]$/.test(str) && enabled.includes(Number(str) - 1)) {
            at = Number(str) - 1;
            render(false);
          }
        };
        process.stdout.write(`${question} ${dim("(↑/↓, Enter)")}\n`);
        render(true);
        emitKeypressEvents(stdin);
        stdin.setRawMode(true);
        stdin.resume();
        stdin.on("keypress", onKey);
      }),
  );
}

/**
 * A checklist: arrow keys (or j/k) move, Space ticks or unticks, Enter confirms. `on` are ticked to
 * start with. Disabled options are shown dimmed, can't be ticked, and are skipped. Once answered, it
 * collapses to the question and what was ticked.
 */
export async function selectMany<T>(question: string, options: Option<T>[], on: (value: T) => boolean): Promise<T[]> {
  needTty();
  const enabled = options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);
  if (!enabled.length) throw new Error(`Nothing to choose for: ${question}`);
  return quiet(
    () =>
      new Promise<T[]>((resolve) => {
        const stdin = process.stdin;
        const wasRaw = stdin.isRaw;
        const ticked = options.map((o) => !o.disabled && on(o.value));
        let at = enabled[0]!;
        const line = (o: Option<T>, i: number) =>
          o.disabled
            ? `     ${dim(`○ ${o.label}${o.hint ? ` ${o.hint}` : ""}`)}`
            : `${i === at ? cyan("  ›") : "   "} ${ticked[i] ? green("◉") : dim("○")} ${i === at ? bold(o.label) : o.label}${o.hint ? ` ${dim(o.hint)}` : ""}`;
        const step = (dir: 1 | -1) => (at = enabled[(enabled.indexOf(at) + dir + enabled.length) % enabled.length]!);
        const render = (first: boolean) => {
          if (!first) process.stdout.write(`\x1b[${options.length}A`);
          for (const [i, o] of options.entries()) process.stdout.write(`\r\x1b[2K${line(o, i)}\n`);
        };
        const finish = () => {
          stdin.off("keypress", onKey);
          stdin.setRawMode(wasRaw);
          stdin.pause();
          const picked = options.filter((_, i) => ticked[i]);
          process.stdout.write(`\x1b[${options.length + 1}A\r\x1b[J${question} ${cyan(picked.map((o) => o.label).join(", ") || "none")}\n`);
          resolve(picked.map((o) => o.value));
        };
        const onKey = (_str: string | undefined, key: { name?: string; ctrl?: boolean } = {}) => {
          if (key.ctrl && key.name === "c") {
            stdin.setRawMode(wasRaw);
            process.stdout.write("\n");
            process.kill(process.pid, "SIGINT");
            return;
          }
          if (key.name === "up" || key.name === "k") step(-1);
          else if (key.name === "down" || key.name === "j" || key.name === "tab") step(1);
          else if (key.name === "space") ticked[at] = !ticked[at];
          else if (key.name === "return" || key.name === "enter") return finish();
          else return;
          render(false);
        };
        process.stdout.write(`${question} ${dim("(↑/↓, Space to tick, Enter)")}\n`);
        render(true);
        emitKeypressEvents(stdin);
        stdin.setRawMode(true);
        stdin.resume();
        stdin.on("keypress", onKey);
      }),
  );
}

/** A menu that answers itself when there's only one real choice (e.g. a single organization). */
export async function choose<T>(question: string, options: Option<T>[]): Promise<T> {
  const enabled = options.filter((o) => !o.disabled);
  if (enabled.length === 1 && options.length === 1) {
    say(`${question} ${cyan(enabled[0]!.label)}`);
    return enabled[0]!.value;
  }
  return select(question, options);
}

/** Instructions for something the admin does by hand, in a browser. */
export function manual(title: string, lines: string[]) {
  out(`\n${bold("✋")} ${bold(title)}\n${lines.map((l) => (l ? `   ${l}` : "")).join("\n")}`);
}
