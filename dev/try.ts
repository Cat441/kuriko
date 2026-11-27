// `npm run try`: Kuriko on this machine from a fresh checkout, in one command. Starts Keycloak and
// Postgres (docker compose), prepares the database and .env files (dev:seed), then runs kuriko-web and
// the gateway until Ctrl-C, and says how to sign in, connect Claude and build a first tool.
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const WEB = "http://localhost:3000";
const GATEWAY = "http://localhost:3939";

const fail = (msg: string): never => {
  console.error(`\n${msg}\n`);
  process.exit(1);
};

const [major, minor] = process.versions.node.split(".").map(Number) as [number, number];
if (major < 22 || (major === 22 && minor < 18)) fail(`Kuriko needs Node 22.18 or newer (this is ${process.versions.node}).`);

// Dependencies as package-lock.json says, or the first thing to fail is the middle of starting up
// (after a git pull that added one, say). npm keeps what it installed in node_modules/.package-lock.json.
const installed = (() => {
  const lockFile = `${root}package-lock.json`;
  const doneFile = `${root}node_modules/.package-lock.json`;
  if (!existsSync(doneFile)) return "Kuriko's dependencies aren't installed yet";
  type Lock = { packages: Record<string, { version?: string; optional?: boolean; link?: boolean }> };
  const want = (JSON.parse(readFileSync(lockFile, "utf8")) as Lock).packages;
  const have = (JSON.parse(readFileSync(doneFile, "utf8")) as Lock).packages;
  // Optional packages include other platforms' builds, which are never installed here.
  const missing = Object.entries(want).filter(([path, p]) => path.startsWith("node_modules/") && !p.optional && !p.link && have[path]?.version !== p.version);
  return missing.length ? `Kuriko's dependencies changed since they were installed (${missing.length} to add or update, e.g. ${missing[0]![0].replace(/^.*node_modules\//, "")})` : null;
})();
if (installed) fail(`${installed}. Run \`npm ci\`, then \`npm run try\` again.`);

const dockerUp = await new Promise<boolean>((r) => execFile("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 15_000 }, (e) => r(!e)));
if (!dockerUp) fail("Docker isn't running. Kuriko's dev stack (Keycloak, Postgres) and the tools you build run in Docker: start Docker Desktop (or the docker daemon) and run `npm run try` again.");

const taken = (port: number) =>
  new Promise<boolean>((r) => {
    const s = connect({ host: "127.0.0.1", port });
    s.once("connect", () => (s.destroy(), r(true)));
    s.once("error", () => r(false));
  });
const busy = [];
for (const [port, what] of [[3000, "kuriko-web"], [3939, "the gateway"], [4000, "local tools"]] as const) if (await taken(port)) busy.push(`:${port} (${what})`);
if (busy.length) fail(`Something is already listening on ${busy.join(", ")}. Stop it (another \`npm run dev:web\`, \`dev:gateway\` or \`stack:up\`?) and run \`npm run try\` again.`);

const step = (label: string, args: string[]) => {
  console.log(`\n▸ ${label}`);
  try {
    execFileSync("npm", args, { cwd: root, stdio: "inherit" });
  } catch {
    fail(`\`npm ${args.join(" ")}\` failed (see above).`);
  }
};
step("Keycloak and Postgres", ["run", "--silent", "dev:up"]);
step("Database, dev policy and .env files", ["run", "--silent", "dev:seed"]);
// Before kuriko-web starts: its dev server watches the whole repository, and refreshes every open page
// when anything in it changes (the gateway builds the kit too, but finds it up to date).
step("The UI kit for tools", ["run", "--silent", "build:ui-kit"]);

console.log("\n▸ kuriko-web and the gateway");
const children: ChildProcess[] = [];
const run = (label: string, script: string) => {
  const c = spawn("npm", ["run", "--silent", script], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  const prefix = (chunk: Buffer) => chunk.toString("utf8").split(/\r?\n/).filter(Boolean).map((l) => (l.startsWith(`[${label}]`) ? `${l}\n` : `[${label}] ${l}\n`)).join("");
  c.stdout!.on("data", (d: Buffer) => process.stdout.write(prefix(d)));
  c.stderr!.on("data", (d: Buffer) => process.stderr.write(prefix(d)));
  c.on("exit", (code) => {
    if (stopping) return;
    console.error(`\n[${label}] stopped (exit ${code}). Stopping Kuriko.`);
    stop(code ?? 1);
  });
  children.push(c);
};
let stopping = false;
const stop = (code: number) => {
  stopping = true;
  for (const c of children) c.kill("SIGTERM");
  process.exit(code);
};
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
run("web", "dev:web");
run("gateway", "dev:gateway");

const up = async (url: string, timeoutMs: number) => {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await new Promise((r) => setTimeout(r, 1000))) {
    const ok = await fetch(url, { signal: AbortSignal.timeout(30_000) }).then((r) => r.ok, () => false);
    if (ok) return;
  }
  console.error(`\n${url} didn't answer within ${timeoutMs / 1000} seconds (its output is above).`);
  stop(1);
};
// The first request also compiles kuriko-web's sign-in route, so the first sign-in isn't slow.
await Promise.all([up(`${WEB}/api/auth/ok`, 180_000), up(`${GATEWAY}/healthz`, 60_000)]);

console.log(`
──────────────────────────────────────────────────────────────────────────────
Kuriko is running on this machine.

  1. Open ${WEB} and sign in as dan / password.
     (dan builds tools; tariq / password is an admin. More users in README.md.)

  2. Connect Claude Code to Kuriko:
       claude mcp add --transport http kuriko-local ${GATEWAY}/mcp
     then run /mcp in Claude Code and sign in as dan.

  3. Ask Claude:
       "Make me a Kuriko tool: a revenue forecast from the deals in the demo database. Chart
       won revenue by month for the last six months and the open pipeline for the next six,
       weighted by a win rate for each stage. Let me make named scenarios (best, base, worst)
       by changing those win rates and how many months deals slip, save them for the team,
       and compare two side by side, with the deals behind each month."
     It deploys a preview; ask for changes, then ask it to publish and open it from ${WEB}.

  4. See it as other people. Ask Claude to share it with everyone, sign out, and sign in as:
       tariq: finance too, so the deals behind each month show contact emails, not •••
       priya: support, whose grants don't cover deals, so she can't open it at all

Tools build and run in Docker (the first build pulls node:24-slim, so it takes a minute).
Ctrl-C stops Kuriko. \`npm run dev:down\` also stops Keycloak and Postgres.
──────────────────────────────────────────────────────────────────────────────
`);
