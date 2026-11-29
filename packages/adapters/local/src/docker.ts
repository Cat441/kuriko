// What makes the local adapter run tools for real: builds with `docker build`, one container per
// revision, and an HTTP server that answers at the addresses the runtime hands out (a tool's own,
// which serves whichever revision is live, and each revision's preview), as a cloud's would.
import { execFile, spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, mkdtempSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

/** Where the local adapter keeps what must survive a restart (`dev --watch` restarts the gateway often). */
export class Store {
  #dir: string | null;

  constructor(dir?: string) {
    this.#dir = dir ?? null;
    if (this.#dir) mkdirSync(join(this.#dir, "sources"), { recursive: true });
  }

  read<T>(name: string, fallback: T): T {
    if (!this.#dir) return fallback;
    try {
      return JSON.parse(readFileSync(join(this.#dir, `${name}.json`), "utf8")) as T;
    } catch {
      return fallback;
    }
  }

  write(name: string, value: unknown) {
    if (this.#dir) writeFileSync(join(this.#dir, `${name}.json`), JSON.stringify(value));
  }

  /** A tool's uploaded source, by source id (ids are made by the builder, so they are safe file names). */
  readSource(sourceId: string): Buffer | null {
    if (!this.#dir) return null;
    const f = join(this.#dir, "sources", `${sourceId}.tgz`);
    return existsSync(f) ? readFileSync(f) : null;
  }

  writeSource(sourceId: string, body: Buffer) {
    if (this.#dir) writeFileSync(join(this.#dir, "sources", `${sourceId}.tgz`), body);
  }

  deleteSource(sourceId: string) {
    if (this.#dir) rmSync(join(this.#dir, "sources", `${sourceId}.tgz`), { force: true });
  }
}

export const NO_DOCKER =
  "Local Kuriko builds and runs tools with Docker, and Docker isn't answering where the gateway runs. Start Docker Desktop (or the docker daemon), then deploy again. (The gateway in `npm run stack:up` is a container with no Docker of its own: build tools with `npm run try` or `npm run dev:gateway` instead.)";

interface Run {
  code: number;
  out: string;
}

/** Runs the docker CLI. Never throws: a missing CLI or daemon comes back as a failed run with NO_DOCKER. */
export function docker(args: string[], opts: { input?: Buffer; timeoutMs?: number } = {}): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    const add = (c: Buffer) => {
      out += c.toString("utf8");
      if (out.length > 200_000) out = out.slice(-100_000);
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    const timer = opts.timeoutMs ? setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs) : null;
    child.on("error", () => resolve({ code: 127, out: NO_DOCKER }));
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (code !== 0 && /Cannot connect to the Docker daemon|docker daemon is not running|error during connect/i.test(out)) out = `${NO_DOCKER}\n\n${out}`;
      resolve({ code: code ?? 1, out });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input ?? undefined);
  });
}

/** Whether a Docker daemon answers (the CLI is installed and the daemon is running). */
export function dockerAvailable(): Promise<boolean> {
  return new Promise((resolve) => execFile("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 10_000 }, (err) => resolve(!err)));
}

/** Images the local builder makes are named for their tool, by image id: local/tools/<tool>@sha256:<id>. */
const LOCAL_IMAGE = /^local\/tools\/[^@]+@(sha256:[0-9a-f]{64})$/;
/** What `docker run` takes for an image the runtime was given. */
export const runnable = (image: string) => LOCAL_IMAGE.exec(image)?.[1] ?? image;

/** Builds an uploaded .tar.gz with `docker build`, the archive itself as the build context. */
export async function dockerBuild(toolId: string, archive: Buffer): Promise<{ image?: string; log: string }> {
  const dir = mkdtempSync(join(tmpdir(), "kuriko-build-"));
  const iid = join(dir, "iid");
  try {
    const r = await docker(["build", "--progress=plain", "--label", "kuriko.local=1", "--label", `kuriko.tool=${toolId}`, "--iidfile", iid, "-"], { input: archive, timeoutMs: 15 * 60_000 });
    const log = r.out.length > 20_000 ? r.out.slice(-20_000) : r.out;
    if (r.code !== 0 || !existsSync(iid)) return { log };
    const id = readFileSync(iid, "utf8").trim();
    if (!/^sha256:[0-9a-f]{64}$/.test(id)) return { log: `${log}\nUnexpected image id: ${id}` };
    return { image: `local/tools/${toolId}@${id}`, log };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface RunnableRevision {
  id: string;
  toolId: string;
  image: string;
  env: Record<string, string>;
}

/** The port tools listen on inside their container (process.env.PORT says so, as on a cloud). */
const TOOL_PORT = 8080;
const START_TIMEOUT_MS = 30_000;
const container = (revisionId: string) => `kuriko-local-${revisionId}`;

/**
 * One container per revision, started when it's deployed (or first asked for, after a restart or a
 * crash) and kept until the revision's preview is retired or the tool is destroyed.
 */
export class Containers {
  #ports = new Map<string, Promise<number>>();

  /** The host port a revision's container answers on, starting it (and waiting for it) if it isn't running. */
  ensure(rev: RunnableRevision): Promise<number> {
    let p = this.#ports.get(rev.id);
    if (!p) {
      p = this.#start(rev).then(async (port) => (await this.#ready(rev, port), port));
      this.#ports.set(rev.id, p);
      p.catch(() => this.#ports.delete(rev.id));
    }
    return p;
  }

  /** Forget a port that stopped answering, so the next ensure looks again (and restarts it if it's gone). */
  forget(revisionId: string) {
    this.#ports.delete(revisionId);
  }

  /** Starts a revision's container afresh (it fails if the image can't run), without waiting for it to listen. */
  async run(rev: RunnableRevision) {
    const name = container(rev.id);
    this.#ports.delete(rev.id);
    await docker(["rm", "-f", name]);
    const env = Object.entries({ ...rev.env, PORT: String(TOOL_PORT) }).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
    const run = await docker([
      "run", "-d", "--name", name,
      "--label", "kuriko.local=1", "--label", `kuriko.tool=${rev.toolId}`, "--label", `kuriko.revision=${rev.id}`,
      // Only this machine reaches it, and only through Kuriko's server below, which checks the invoke header.
      "-p", `127.0.0.1::${TOOL_PORT}`,
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      ...env, runnable(rev.image),
    ], { timeoutMs: 10 * 60_000 });
    if (run.code !== 0) throw new Error(run.out.trim() || `docker run exited with ${run.code}`);
  }

  async #start(rev: RunnableRevision): Promise<number> {
    const name = container(rev.id);
    const running = await docker(["inspect", "-f", "{{.State.Running}}", name]);
    if (!(running.code === 0 && running.out.trim() === "true")) await this.run(rev);
    const port = await this.#port(name);
    if (port) return port;
    throw new Error(await this.#exited(rev));
  }

  /** Why a container isn't running, from its exit code and the end of its log. */
  async #exited(rev: RunnableRevision) {
    const state = await docker(["inspect", "-f", "{{.State.ExitCode}}", container(rev.id)]);
    const logs = await docker(["logs", "--tail", "40", container(rev.id)]);
    return `it exited (code ${state.out.trim()}) before listening on PORT. Its log:\n${logs.out.trim()}`;
  }

  async #port(name: string) {
    const r = await docker(["port", name, `${TOOL_PORT}/tcp`]);
    const port = Number(/:(\d+)\s*$/m.exec(r.out)?.[1]);
    return r.code === 0 && port ? port : null;
  }

  /** Waits for a started container to listen; if it exits first, says why from its log. */
  async #ready(rev: RunnableRevision, port: number) {
    for (const deadline = Date.now() + START_TIMEOUT_MS; Date.now() < deadline; ) {
      if (await answers(port, 1_000)) return;
      const state = await docker(["inspect", "-f", "{{.State.Running}}", container(rev.id)]);
      if (state.code === 0 && state.out.trim() === "false") {
        this.forget(rev.id);
        throw new Error(await this.#exited(rev));
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    this.forget(rev.id);
    throw new Error(`it didn't listen on PORT (${TOOL_PORT}) within ${START_TIMEOUT_MS / 1000} seconds`);
  }

  async stop(revisionId: string) {
    this.#ports.delete(revisionId);
    await docker(["rm", "-f", container(revisionId)]);
  }

  async stopTool(toolId: string) {
    const r = await docker(["ps", "-aq", "--filter", `label=kuriko.tool=${toolId}`, "--filter", "label=kuriko.local=1"]);
    const ids = r.out.split(/\s+/).filter((s) => /^[0-9a-f]{12,64}$/.test(s));
    for (const k of [...this.#ports.keys()]) if (k.startsWith(`${toolId}-`)) this.#ports.delete(k);
    if (ids.length) await docker(["rm", "-f", ...ids]);
  }
}

/**
 * Whether a tool answers HTTP on 127.0.0.1:port, with any status. (A TCP connection isn't enough:
 * Docker Desktop's port proxy accepts one before anything in the container is listening.)
 */
function answers(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const r = request({ host: "127.0.0.1", port, method: "HEAD", path: "/", timeout: timeoutMs }, (res) => (res.resume(), resolve(true)));
    r.on("timeout", () => r.destroy());
    r.on("error", () => resolve(false));
    r.end();
  });
}

export interface Routes {
  /** The revision serving /tools/<toolId>: the live one, or null. */
  live(toolId: string): RunnableRevision | null;
  /** The revision serving /revisions/<id>, while its preview is kept; else null. */
  preview(revisionId: string): RunnableRevision | null;
}

/**
 * The local stand-in for a cloud's tool addresses: /tools/<toolId>/… serves the live revision and
 * /revisions/<id>/… one revision, only to callers with Kuriko's invoke header (as on a cloud, where
 * tools aren't reachable without the runtime's credential). The rest of the path goes to the tool.
 */
export function serveTools(o: { port: number; invoker: string; routes: Routes; containers: Containers }): Promise<{ server: Server; base: string }> {
  const server = createServer(async (req, res) => {
    const m = /^\/(tools|revisions)\/([^/?]+)(.*)$/s.exec(req.url ?? "");
    if (!m) return void res.writeHead(404).end("Not found");
    if (req.headers.authorization !== `Bearer ${o.invoker}`) return void res.writeHead(403).end("Tools only answer Kuriko");
    const rev = m[1] === "tools" ? o.routes.live(decodeURIComponent(m[2]!)) : o.routes.preview(decodeURIComponent(m[2]!));
    if (!rev) return void res.writeHead(404).end(m[1] === "tools" ? "Nothing is live" : "No such preview");
    const path = m[3]!.startsWith("/") ? m[3]! : `/${m[3]!}`;
    await proxy(req, res, rev, path, o.containers, true);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port, "127.0.0.1", () => {
      server.unref(); // never keeps a process alive on its own
      resolve({ server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    });
  });
}

async function proxy(req: IncomingMessage, res: ServerResponse, rev: RunnableRevision, path: string, containers: Containers, retry: boolean) {
  let port: number;
  try {
    port = await containers.ensure(rev);
  } catch (e) {
    return void res.writeHead(502, { "content-type": "text/plain; charset=utf-8" }).end(`${rev.id} couldn't start: ${(e as Error).message}`);
  }
  const headers = { ...req.headers, host: `127.0.0.1:${port}` };
  delete headers.authorization; // Kuriko's invoke credential is for reaching the tool, not for the tool
  const up = request({ host: "127.0.0.1", port, method: req.method, path, headers }, (ur) => {
    res.writeHead(ur.statusCode ?? 502, ur.headers);
    ur.pipe(res);
  });
  up.on("error", (e) => {
    // A container that died since: start it again, and try once more if nothing was sent yet (a
    // request with a body has been read by now, so only GET and HEAD can be sent again).
    containers.forget(rev.id);
    const again = retry && !res.headersSent && (e as NodeJS.ErrnoException).code === "ECONNREFUSED" && (req.method === "GET" || req.method === "HEAD");
    if (again) return void proxy(req, res, rev, path, containers, false);
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain; charset=utf-8" }).end(`${rev.id} didn't answer: ${e.message}`);
    else res.destroy();
  });
  req.pipe(up);
}
