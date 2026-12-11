import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import {
  NotFoundError,
  PREVIEWS_KEPT,
  UPLOAD_HEADERS,
  type Build,
  type Builder,
  type CloudAdapter,
  type DeployInput,
  type Keys,
  type Revision,
  type Runtime,
  type SecretRef,
  type Secrets,
  type ToolAddresses,
  type ToolStatus,
} from "@kuriko/adapter-core";
import { Containers, Store, docker, dockerBuild, serveTools, type RunnableRevision } from "./docker.ts";

export { dockerAvailable } from "./docker.ts";
export { localDataDir } from "./data-dir.ts";
export { fromEnv } from "./from-env.ts";

/**
 * The adapter for development and CI. It models revisions, traffic and rollback exactly as a cloud
 * adapter must. Two ways to run it:
 *
 * - With `serve`, it is a small cloud on this machine: builds run `docker build`, each revision runs
 *   in its own container, and its addresses answer (see ./docker.ts). With `dataDir` it keeps its
 *   state there, so a restarted gateway still serves every tool. This is what `KURIKO_CLOUD=local` runs.
 * - Without, it runs nothing: builds succeed instantly and addresses point at `baseUrl`, so tests can
 *   stand a fake tool there and see exactly what reaches it.
 */

interface ToolState {
  revisions: Revision[];
  /** Revisions that have been live, oldest first; the last one is live now. */
  promotions: string[];
  /** Each revision's configuration, by revision id (non-secret only, as DeployInput says). */
  env?: Record<string, Record<string, string>>;
}

const INVOKER = "local-kuriko-invoker";

class LocalRuntime implements Runtime {
  #tools: Map<string, ToolState>;
  #baseUrl: Promise<string>;
  #previewsKept: number;
  #store: Store;
  #containers: Containers | null;
  #server: Promise<{ server: Server; base: string }> | null = null;

  constructor(o: { baseUrl: string; previewsKept?: number; store: Store; serve?: { port: number } }) {
    this.#previewsKept = o.previewsKept ?? PREVIEWS_KEPT;
    this.#store = o.store;
    this.#tools = new Map(Object.entries(o.store.read<Record<string, ToolState>>("runtime", {})).map(([k, t]) => [k, { ...t, revisions: t.revisions.map((r) => ({ ...r, createdAt: new Date(r.createdAt) })) }]));
    if (o.serve) {
      const containers = (this.#containers = new Containers());
      this.#server = serveTools({ port: o.serve.port, invoker: INVOKER, containers, routes: { live: (id) => this.#live(id), preview: (id) => this.#preview(id) } });
      this.#baseUrl = this.#server.then((s) => s.base);
      this.#baseUrl.catch(() => {}); // reported by the first call that needs it
    } else {
      this.#containers = null;
      this.#baseUrl = Promise.resolve(o.baseUrl);
    }
  }

  #save() {
    this.#store.write("runtime", Object.fromEntries(this.#tools));
  }

  #runnable(toolId: string, t: ToolState, r: Revision): RunnableRevision {
    return { id: r.id, toolId, image: r.image, env: t.env?.[r.id] ?? {} };
  }

  #live(toolId: string) {
    const t = this.#tools.get(toolId);
    const r = t && t.revisions.find((x) => x.id === t.promotions.at(-1));
    return t && r ? this.#runnable(toolId, t, r) : null;
  }

  #preview(revisionId: string) {
    for (const [toolId, t] of this.#tools) {
      const r = t.revisions.find((x) => x.id === revisionId);
      if (r) return r.previewUrl ? this.#runnable(toolId, t, r) : null;
    }
    return null;
  }

  /** Stops serving (the containers keep running, so a new adapter on the same dataDir picks them up). */
  async close() {
    const s = await this.#server?.catch(() => null);
    await new Promise<void>((r) => (s ? s.server.close(() => r()) : r()));
  }

  #get(toolId: string) {
    const t = this.#tools.get(toolId);
    if (!t) throw new NotFoundError(`No tool "${toolId}"`);
    return t;
  }

  async #status(toolId: string, t: ToolState): Promise<ToolStatus> {
    const liveId = t.promotions.at(-1);
    return {
      toolId,
      live: t.revisions.find((r) => r.id === liveId) ?? null,
      revisions: [...t.revisions].reverse(),
      url: `${await this.#baseUrl}/tools/${toolId}`,
    };
  }

  async deploy({ toolId, image, env }: DeployInput) {
    const base = await this.#baseUrl;
    const t = this.#tools.get(toolId) ?? { revisions: [], promotions: [] };
    const id = `${toolId}-${String(t.revisions.length + 1).padStart(5, "0")}-${randomUUID().slice(0, 6)}`;
    const rev: Revision = { id, image, createdAt: new Date(), previewUrl: `${base}/revisions/${id}` };
    // As on a cloud, a revision that can't start isn't one: start it before saying it exists.
    if (this.#containers) await this.#containers.run({ id, toolId, image, env: env ?? {} });
    this.#tools.set(toolId, t);
    t.revisions.push(rev);
    t.env = { ...t.env, [id]: env ?? {} };
    // As on a real cloud: only the newest previews (and the live revision's) keep their address.
    const liveId = t.promotions.at(-1);
    const previews = t.revisions.filter((r) => r.id !== liveId && r.previewUrl);
    const retired = previews.slice(0, Math.max(0, previews.length - this.#previewsKept));
    for (const r of retired) r.previewUrl = "";
    this.#save();
    // A retired preview's container has nothing left to serve, unless it's published later (then it starts again).
    for (const r of retired) if (r.id !== liveId) await this.#containers?.stop(r.id);
    return rev;
  }

  async promote(toolId: string, revisionId: string) {
    const t = this.#get(toolId);
    if (!t.revisions.some((r) => r.id === revisionId)) throw new NotFoundError(`No revision "${revisionId}"`);
    if (t.promotions.at(-1) !== revisionId) t.promotions.push(revisionId);
    this.#save();
    return this.#status(toolId, t);
  }

  async rollback(toolId: string) {
    const t = this.#get(toolId);
    if (t.promotions.length < 2) throw new Error(`"${toolId}" has no earlier live revision to roll back to`);
    t.promotions.pop();
    this.#save();
    return this.#status(toolId, t);
  }

  async status(toolId: string) {
    const t = this.#tools.get(toolId);
    return t ? this.#status(toolId, t) : null;
  }

  async destroy(toolId: string) {
    this.#tools.delete(toolId);
    this.#save();
    await this.#containers?.stopTool(toolId);
  }

  /** Local tools take a shared header, so tests can tell a call came through Kuriko. */
  async invokeHeaders() {
    return { authorization: `Bearer ${INVOKER}` };
  }
}

const UPLOAD_TTL_MS = 30 * 60_000;

interface UploadState {
  toolId: string;
  token: string;
  expires: number;
  /** Whether the body arrived (it's kept in the store, or in `body` without one). */
  done?: boolean;
  body?: Buffer;
}

/**
 * Takes uploads over real HTTP (like a cloud's signed upload URL). With `docker`, builds them with
 * `docker build`; without, "builds" them instantly, the image named after the archive's hash, and
 * fails, with a log, if there's no Dockerfile.
 */
class LocalBuilder implements Builder {
  #uploads: Map<string, UploadState>;
  #builds: Map<string, Build>;
  #logs: Map<string, string>;
  #server: Promise<{ server: Server; base: string }> | null = null;
  #store: Store;
  #docker: boolean;

  constructor(o: { store: Store; docker: boolean }) {
    this.#store = o.store;
    this.#docker = o.docker;
    this.#uploads = new Map(Object.entries(o.store.read<Record<string, UploadState>>("uploads", {})));
    // A build that was running when the gateway stopped never finished.
    const builds = Object.entries(o.store.read<Record<string, Build>>("builds", {})).map(([k, b]): [string, Build] =>
      [k, b.state === "running" ? { id: b.id, state: "failed", log: "The build stopped when Kuriko restarted. Deploy again." } : b]);
    this.#builds = new Map(builds);
    this.#logs = new Map(builds.map(([k, b]) => [k, b.log ?? ""]));
  }

  #save() {
    this.#store.write("uploads", Object.fromEntries([...this.#uploads].map(([k, { body: _, ...u }]) => [k, u])));
    this.#store.write("builds", Object.fromEntries(this.#builds));
  }

  #body(sourceId: string) {
    const u = this.#uploads.get(sourceId);
    if (!u?.done) return null;
    return u.body ?? this.#store.readSource(sourceId);
  }

  #listen() {
    this.#server ??= new Promise((resolve) => {
      const server = createServer(async (req, res) => {
        const [, sourceId, token] = /^\/uploads\/([^/]+)\/([^/?]+)$/.exec(req.url ?? "") ?? [];
        const u = sourceId ? this.#uploads.get(sourceId) : undefined;
        if (req.method !== "PUT" || !u || u.token !== token || u.done || Date.now() > u.expires) return void res.writeHead(403).end();
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        u.body = Buffer.concat(chunks);
        u.done = true;
        this.#store.writeSource(sourceId!, u.body);
        this.#save();
        res.writeHead(200).end();
      });
      server.listen(0, "127.0.0.1", () => {
        server.unref(); // never keeps a process alive
        resolve({ server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
      });
    });
    return this.#server;
  }

  async createUpload(toolId: string) {
    const { base } = await this.#listen();
    const sourceId = `${toolId}-${randomUUID().slice(0, 8)}`;
    const token = randomBytes(16).toString("hex");
    const expires = Date.now() + UPLOAD_TTL_MS;
    this.#uploads.set(sourceId, { toolId, token, expires });
    this.#save();
    return { sourceId, url: `${base}/uploads/${sourceId}/${token}`, headers: { ...UPLOAD_HEADERS }, expiresAt: new Date(expires) };
  }

  async uploaded(sourceId: string) {
    return this.#body(sourceId)?.length ?? null;
  }

  async start(toolId: string, sourceId: string): Promise<Build> {
    const u = this.#uploads.get(sourceId);
    const body = this.#body(sourceId);
    if (!u || !body || u.toolId !== toolId) throw new NotFoundError(`No uploaded source "${sourceId}"`);
    const id = `build-${randomUUID().slice(0, 8)}`;
    if (this.#docker) {
      const build: Build = { id, state: "running" };
      this.#builds.set(id, build);
      this.#logs.set(id, "");
      this.#save();
      void dockerBuild(toolId, body).then(({ image, log }) => {
        this.#builds.set(id, image ? { id, state: "succeeded", image } : { id, state: "failed", log });
        this.#logs.set(id, log);
        this.#save();
      });
      return { ...build };
    }
    const build: Build = hasDockerfile(body)
      ? { id, state: "succeeded", image: `local/tools/${toolId}@sha256:${createHash("sha256").update(body).digest("hex")}` }
      : { id, state: "failed", log: "ERROR: failed to solve: failed to read dockerfile: open Dockerfile: no such file or directory" };
    this.#builds.set(id, build);
    this.#logs.set(id, `Building ${toolId} from ${sourceId}\n${build.state === "succeeded" ? `Pushed ${build.image}` : build.log}\n`);
    this.#save();
    return build;
  }

  async log(buildId: string) {
    return this.#logs.get(buildId) ?? "";
  }

  /** Local uploads are never cleaned up, so keeping only checks there is something to keep. */
  async keep(sourceId: string) {
    if (!this.#body(sourceId)) throw new NotFoundError(`No uploaded source "${sourceId}"`);
  }

  async source(sourceId: string) {
    return this.#body(sourceId);
  }

  async images(toolId: string) {
    return [...this.#builds.values()].flatMap((b) => (b.image && imageTool(b.image) === toolId ? [b.image] : []));
  }

  /** By the tool each upload and image was made for, never by an id's prefix (another tool's may start the same). */
  async forget(toolId: string) {
    for (const [sourceId, u] of this.#uploads) {
      if (u.toolId !== toolId) continue;
      this.#uploads.delete(sourceId);
      this.#store.deleteSource(sourceId);
    }
    for (const [buildId, b] of this.#builds) {
      if (!b.image || imageTool(b.image) !== toolId) continue;
      // Docker's own copy, where there is one (removing an image that's gone already is fine).
      if (this.#docker) await docker(["image", "rm", "--force", b.image.slice(b.image.indexOf("@") + 1)]).catch(() => {});
      this.#builds.delete(buildId);
      this.#logs.delete(buildId);
    }
    this.#save();
  }

  async status(buildId: string) {
    const b = this.#builds.get(buildId);
    if (!b) throw new NotFoundError(`No build "${buildId}"`);
    return { ...b };
  }
}

/** The tool an image was built for: local/tools/<tool>@sha256:… */
const imageTool = (image: string) => /^local\/tools\/([a-z0-9-]+)@/.exec(image)?.[1] ?? null;

/** Whether a .tar.gz holds ./Dockerfile at its root (reads the tar headers only). */
function hasDockerfile(archive: Buffer) {
  let tar: Buffer;
  try {
    tar = gunzipSync(archive);
  } catch {
    return false;
  }
  for (let off = 0; off + 512 <= tar.length; ) {
    const name = tar.subarray(off, off + 100).toString("utf8").replace(/\0.*$/s, "");
    if (!name) break;
    if (name.replace(/^\.\//, "") === "Dockerfile") return true;
    const size = parseInt(tar.subarray(off + 124, off + 136).toString("utf8").replace(/\0.*$/s, "").trim() || "0", 8);
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return false;
}

class LocalSecrets implements Secrets {
  #values: ReadonlyMap<string, string>;

  constructor(values: Record<string, string>) {
    this.#values = new Map(Object.entries(values));
  }

  ref(name: string): SecretRef {
    return { id: name };
  }

  async read(ref: SecretRef) {
    const v = this.#values.get(ref.id);
    if (v === undefined) throw new NotFoundError(`No secret "${ref.id}"`);
    return v;
  }
}

/** AES-256-GCM with the context as associated data, standing in for a cloud KMS. */
class LocalKeys implements Keys {
  #key: Buffer;

  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error("Local key must be 32 bytes");
    this.#key = key;
  }

  async encrypt(plaintext: Uint8Array, context: string) {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.#key, iv).setAAD(Buffer.from(context));
    const body = Buffer.concat([c.update(plaintext), c.final()]);
    return new Uint8Array(Buffer.concat([iv, c.getAuthTag(), body]));
  }

  async decrypt(ciphertext: Uint8Array, context: string) {
    const buf = Buffer.from(ciphertext);
    const d = createDecipheriv("aes-256-gcm", this.#key, buf.subarray(0, 12))
      .setAAD(Buffer.from(context))
      .setAuthTag(buf.subarray(12, 28));
    return new Uint8Array(Buffer.concat([d.update(buf.subarray(28)), d.final()]));
  }
}

/**
 * Tools at <tag>.localhost under the gateway's own port: browsers and Node send every *.localhost
 * name to this machine, and each is its own origin. Nothing to set up, so there's always a free one.
 */
class LocalAddresses implements ToolAddresses {
  origin(gatewayUrl: string, tag: string) {
    if (!/^t-[0-9a-f]{8}$/.test(tag)) throw new Error(`Not a tool address tag: ${tag}`);
    const u = new URL(gatewayUrl);
    return `${u.protocol}//${tag}.${u.host}`;
  }
  free(taken: ReadonlySet<string>) {
    for (;;) {
      const tag = `t-${randomBytes(4).toString("hex")}`;
      if (!taken.has(tag)) return tag;
    }
  }
  isToolHost(host: string) {
    return /^t-[0-9a-f]{8}\./i.test(host);
  }
}

export interface LocalAdapterOptions {
  /** Secrets by reference id. */
  secrets?: Record<string, string>;
  /** 32-byte key. Defaults to a random key, so ciphertext doesn't survive a restart. */
  key?: Buffer;
  /** Without `serve`: where tools' addresses point (a fake tool, in tests). Ignored with `serve`. */
  baseUrl?: string;
  /**
   * Build with Docker, run each revision in a container, and answer at tools' addresses on this port
   * (127.0.0.1; 0 picks a free one). Keep the port fixed across restarts: Kuriko stores the addresses.
   */
  serve?: { port: number };
  /** Keep revisions, uploads and builds here, so a restart still serves every tool. */
  dataDir?: string;
  /** Newest revisions per tool that keep a preview, besides the live one (default PREVIEWS_KEPT). */
  previewsKept?: number;
}

export interface LocalAdapter extends CloudAdapter {
  /** Stops answering at tools' addresses. Containers keep running for the next adapter on the same dataDir. */
  close(): Promise<void>;
}

export function createLocalAdapter(opts: LocalAdapterOptions = {}): LocalAdapter {
  const store = new Store(opts.dataDir);
  const runtime = new LocalRuntime({ baseUrl: opts.baseUrl ?? "http://localhost:4000", previewsKept: opts.previewsKept, store, serve: opts.serve });
  return {
    name: "local",
    runtime,
    addresses: new LocalAddresses(),
    builder: new LocalBuilder({ store, docker: !!opts.serve }),
    secrets: new LocalSecrets(opts.secrets ?? {}),
    keys: new LocalKeys(opts.key ?? randomBytes(32)),
    close: () => runtime.close(),
  };
}
