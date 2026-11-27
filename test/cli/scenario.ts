// A test's fake cloud: rules answering the CLI's calls (programs it runs, and its fetches), and a
// record of every call. Shared by fake-cloud.ts (one process per program call) and fake-fetch.ts (in
// the CLI's own process), so a scenario reads the same whichever way the CLI reaches the cloud.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Rule {
  /** gcloud, terraform, git, docker, or fetch. */
  cmd: string;
  /** Matched against the arguments joined by spaces; for fetch, "<METHOD> <url>". */
  args: string;
  stdout?: string;
  stderr?: string;
  exit?: number;
  /** fetch: the response's status (200 if unset); its body is `stdout`. */
  status?: number;
  /** Answers this many calls, then stops matching (for something that changes, like a secret being made). */
  times?: number;
  /** Files to write, relative to the folder the call ran in (terraform's -out plan file, say). */
  writes?: Record<string, string>;
}

export interface Call {
  cmd: string;
  args: string[];
  /** What the CLI sent: a program's stdin, or a fetch's body. */
  stdin: string;
  cwd: string;
}

export function scenarioDir(): string {
  const dir = process.env.FAKE_CLOUD_DIR;
  if (!dir) throw new Error("fake cloud: FAKE_CLOUD_DIR isn't set");
  return dir;
}

/** Writes the call down and finds its answer: the first unused matching rule, or null (also written down). */
export function answer(call: Call): Rule | null {
  const dir = scenarioDir();
  appendFileSync(join(dir, "calls.jsonl"), JSON.stringify(call) + "\n");
  const rules = JSON.parse(readFileSync(join(dir, "scenario.json"), "utf8")) as Rule[];
  const usedFile = join(dir, "used.json");
  let used: number[] = [];
  try {
    used = JSON.parse(readFileSync(usedFile, "utf8")) as number[];
  } catch {
    // The first call.
  }
  const line = call.args.join(" ");
  const i = rules.findIndex((r, i) => r.cmd === call.cmd && new RegExp(r.args).test(line) && (r.times === undefined || (used[i] ?? 0) < r.times));
  if (i === -1) {
    // Written down, since the CLI may take a failure as an answer (has() does).
    appendFileSync(join(dir, "unanswered.txt"), `${call.cmd} ${line}\n`);
    return null;
  }
  used[i] = (used[i] ?? 0) + 1;
  writeFileSync(usedFile, JSON.stringify(used));
  return rules[i]!;
}
