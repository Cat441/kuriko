import { spawn } from "node:child_process";
import { stripVTControlCharacters } from "node:util";

export class CommandError extends Error {
  readonly command: string;
  readonly code: number | null;
  readonly stderr: string;
  constructor(command: string, code: number | null, rawStderr: string) {
    const stderr = stripVTControlCharacters(rawStderr);
    super(`${command} failed (exit ${code})${stderr.trim() ? `:\n${stderr.trim().split("\n").slice(-15).join("\n")}` : ""}`);
    this.command = command;
    this.code = code;
    this.stderr = stderr;
  }

  /** The line that says what went wrong, rather than the first line of a long error. */
  get reason(): string {
    const lines = this.stderr.split("\n").map((l) => l.replace(/^[│╷╵\s]+/, "").trim()).filter(Boolean);
    return lines.find((l) => /^error\b/i.test(l))?.replace(/^error:?\s*/i, "") ?? lines[0] ?? `exit ${this.code}`;
  }
}

/** Google refusing a stored sign-in that has expired or needs re-authenticating (Workspace session limits). */
export const expiredSignIn = (text: string) => /invalid_rapt|reauth related error|invalid_grant|Reauthentication (is )?(required|failed)/i.test(text);

export interface RunOptions {
  cwd?: string;
  /** Show the command's output to the person as it runs (terraform apply/destroy) instead of capturing it. */
  inherit?: boolean;
  /** Show the output as it runs and also capture it, so a failure can be recognised afterwards. */
  tee?: boolean;
  /** Written to the program's stdin (how secrets reach gcloud: never as an argument). */
  input?: string;
  env?: Record<string, string>;
}

/** Runs a program (never through a shell) and returns its stdout. Throws CommandError on failure. */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    // gcloud whose output we capture must never ask anything: it would ask on the terminal directly
    // (e.g. for a password when Google wants the sign-in renewed), where the prompt is hidden and the
    // command hangs. With prompts off it fails instead, and requireSignIn offers a proper sign-in.
    const quiet = cmd === "gcloud" && !opts.inherit ? { CLOUDSDK_CORE_DISABLE_PROMPTS: "1" } : {};
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...quiet, ...opts.env },
      stdio: opts.inherit ? "inherit" : [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    let out = "";
    let err = "";
    child.stdout?.on("data", (d: Buffer) => ((out += d), opts.tee && process.stdout.write(d)));
    child.stderr?.on("data", (d: Buffer) => ((err += d), opts.tee && process.stderr.write(d)));
    child.on("error", (e) => reject(new CommandError(cmd, null, e.message)));
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new CommandError(`${cmd} ${args[0] ?? ""}`.trim(), code, err))));
  });
}

export async function runJson<T>(cmd: string, args: string[], opts: RunOptions = {}): Promise<T> {
  return JSON.parse(await run(cmd, args, opts)) as T;
}

/** True if the program can be started at all. */
export async function has(cmd: string, versionArg = "--version") {
  try {
    await run(cmd, [versionArg]);
    return true;
  } catch {
    return false;
  }
}
