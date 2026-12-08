import { randomBytes } from "node:crypto";
import { NotFoundError, UPLOAD_HEADERS, type Build, type Builder } from "@kuriko/adapter-core";
import { GcpApiError, type AuthedFetch, type Call } from "./api.ts";
import { serviceId } from "./runtime.ts";

export interface GcpBuilderConfig {
  project: string;
  region: string;
  /** Holds uploaded source archives (deleted after a few days by the bucket's lifecycle rule). */
  sourcesBucket: string;
  /** Holds build logs, written by builds and read by the gateway. */
  logsBucket: string;
  /** Identity builds run as: reads sources, writes logs, pushes to the tools repository. Nothing else. */
  builderServiceAccount: string;
  /** Docker repository for tool images, e.g. europe-west2-docker.pkg.dev/<project>/kuriko-tools. */
  toolsRepository: string;
}

/** How long Kuriko accepts an upload for. (GCS keeps the session itself open longer; Kuriko stops looking.) */
const UPLOAD_TTL_MS = 30 * 60_000;
const LOG_TAIL_LINES = 80;
const MAX_LOG_CHARS = 200_000;
const SOURCE = /^sources\/([a-z][a-z0-9-]*)\/([0-9a-f]{16})\.tgz$/;
const BUILD_ID = /^[0-9a-f-]{36}$/;
const RUNNING = new Set(["STATUS_UNKNOWN", "PENDING", "QUEUED", "WORKING"]);
/** The one build step's arguments. Exported for the test that keeps it off the cloudbuild network. */
export const BUILD_ARGS = (image: string) => ["build", "-t", image, "."];

interface CloudBuild {
  id: string;
  status: string;
  statusDetail?: string;
  failureInfo?: { detail?: string };
  results?: { images?: { name: string; digest: string }[] };
  substitutions?: Record<string, string>;
}

const enc = encodeURIComponent;
/** Where a source that built is kept: outside sources/, so the cleanup rule never reaches it. */
const kept = (sourceId: string) => sourceId.replace(/^sources\//, "kept/");

/**
 * Cloud Build in the customer's project. Source arrives through a GCS resumable upload, whose
 * session URL is the only credential the builder's machine ever holds; the gateway never handles
 * the bytes. Each build runs `docker build` as the builder identity and pushes one image.
 */
export class GcpBuilder implements Builder {
  readonly #call: Call;
  readonly #fetch: AuthedFetch;
  readonly #cfg: GcpBuilderConfig;

  constructor(call: Call, authed: AuthedFetch, cfg: GcpBuilderConfig) {
    this.#call = call;
    this.#fetch = authed;
    this.#cfg = cfg;
  }

  get #builds() {
    return `https://cloudbuild.googleapis.com/v1/projects/${this.#cfg.project}/locations/${this.#cfg.region}/builds`;
  }

  async createUpload(toolId: string) {
    serviceId(toolId); // validates the id
    const sourceId = `sources/${toolId}/${randomBytes(8).toString("hex")}.tgz`;
    // ifGenerationMatch=0: the object can be written exactly once, so a leaked URL can't replace it.
    const url =
      `https://storage.googleapis.com/upload/storage/v1/b/${this.#cfg.sourcesBucket}/o` +
      `?uploadType=resumable&ifGenerationMatch=0&name=${enc(sourceId)}`;
    const res = await this.#fetch(url, { method: "POST", headers: { "x-upload-content-type": "application/gzip" }, body: "" });
    const session = res.headers.get("location");
    if (!res.ok || !session) throw new Error(`Couldn't start an upload: ${res.status} ${await res.text()}`);
    return { sourceId, url: session, headers: { ...UPLOAD_HEADERS }, expiresAt: new Date(Date.now() + UPLOAD_TTL_MS) };
  }

  async uploaded(sourceId: string) {
    if (!SOURCE.test(sourceId)) throw new NotFoundError(`Not a source: ${sourceId}`);
    try {
      const o = await this.#call<{ size: string }>("GET", `https://storage.googleapis.com/storage/v1/b/${this.#cfg.sourcesBucket}/o/${enc(sourceId)}`);
      return Number(o.size);
    } catch (e) {
      if (e instanceof NotFoundError) return null;
      throw e;
    }
  }

  async start(toolId: string, sourceId: string): Promise<Build> {
    const m = SOURCE.exec(sourceId);
    if (!m || m[1] !== toolId) throw new NotFoundError(`Not a source for ${toolId}: ${sourceId}`);
    if ((await this.uploaded(sourceId)) === null) throw new NotFoundError(`Nothing uploaded yet for ${sourceId}`);
    const image = `${this.#cfg.toolsRepository}/${toolId}:${m[2]}`;
    const op = await this.#call<{ metadata?: { build?: CloudBuild } }>("POST", this.#builds, {
      source: { storageSource: { bucket: this.#cfg.sourcesBucket, object: sourceId } },
      // No --network=cloudbuild: that network serves the builder's credentials to RUN steps, which
      // run the tool's own code. On Docker's default network a build reaches the internet (base
      // images, npm) but has no cloud identity. The adapter contract checks this.
      steps: [{ name: "gcr.io/cloud-builders/docker", args: BUILD_ARGS(image) }],
      images: [image],
      serviceAccount: `projects/${this.#cfg.project}/serviceAccounts/${this.#cfg.builderServiceAccount}`,
      logsBucket: `gs://${this.#cfg.logsBucket}`,
      options: { logging: "GCS_ONLY" },
      timeout: "900s",
      tags: ["kuriko-tool", serviceId(toolId)],
    });
    const b = op.metadata?.build;
    if (!b?.id) throw new Error("Cloud Build didn't return a build");
    return this.#toBuild(b);
  }

  async status(buildId: string) {
    if (!BUILD_ID.test(buildId)) throw new NotFoundError(`Not a build: ${buildId}`);
    return this.#toBuild(await this.#call<CloudBuild>("GET", `${this.#builds}/${buildId}`));
  }

  async #toBuild(b: CloudBuild): Promise<Build> {
    if (RUNNING.has(b.status)) return { id: b.id, state: "running" };
    const pushed = b.results?.images?.[0];
    if (b.status === "SUCCESS" && pushed) return { id: b.id, state: "succeeded", image: `${pushed.name.replace(/:[^:/]+$/, "")}@${pushed.digest}` };
    const why = b.failureInfo?.detail ?? b.statusDetail ?? b.status;
    return { id: b.id, state: "failed", log: [await this.#logTail(b.id), `Build ${b.status.toLowerCase()}: ${why}`].filter(Boolean).join("\n") };
  }

  async #logTail(buildId: string) {
    return (await this.log(buildId)).trimEnd().split("\n").slice(-LOG_TAIL_LINES).join("\n");
  }

  /**
   * Copies the upload to kept/, which the bucket's cleanup rule (sources/ only, after 3 days)
   * leaves alone. Only the gateway does this; an upload link can only write under sources/.
   */
  async keep(sourceId: string) {
    if (!SOURCE.test(sourceId)) throw new NotFoundError(`Not a source: ${sourceId}`);
    const o = (name: string) => `b/${this.#cfg.sourcesBucket}/o/${enc(name)}`;
    try {
      // ifGenerationMatch=0: a kept source is never replaced.
      await this.#call("POST", `https://storage.googleapis.com/storage/v1/${o(sourceId)}/copyTo/${o(kept(sourceId))}?ifGenerationMatch=0`, {});
    } catch (e) {
      if (e instanceof GcpApiError && e.status === 412) return; // already kept
      throw e;
    }
  }

  async source(sourceId: string) {
    if (!SOURCE.test(sourceId)) throw new NotFoundError(`Not a source: ${sourceId}`);
    for (const name of [kept(sourceId), sourceId]) {
      const res = await this.#fetch(`https://storage.googleapis.com/storage/v1/b/${this.#cfg.sourcesBucket}/o/${enc(name)}?alt=media`);
      if (res.status === 404) continue;
      if (!res.ok) throw new GcpApiError(res.status, `Couldn't read ${name}: ${res.status} ${await res.text()}`);
      return Buffer.from(await res.arrayBuffer());
    }
    return null;
  }

  /** The tools repository as Artifact Registry's API names it, from <region>-docker.pkg.dev/<project>/<repo>. */
  get #registry() {
    const m = /^([a-z0-9-]+)-docker\.pkg\.dev\/([^/]+)\/([^/]+)$/.exec(this.#cfg.toolsRepository);
    if (!m) throw new Error(`Not an Artifact Registry Docker repository: ${this.#cfg.toolsRepository}`);
    return `https://artifactregistry.googleapis.com/v1/projects/${m[2]}/locations/${m[1]}/repositories/${m[3]}`;
  }

  /** Each tool's images are one package, named after the tool (start: <repository>/<tool>:<source>). */
  async images(toolId: string) {
    serviceId(toolId); // validates the id
    const out: string[] = [];
    let pageToken: string | undefined;
    do {
      let page: { versions?: { name: string }[]; nextPageToken?: string };
      try {
        page = await this.#call("GET", `${this.#registry}/packages/${enc(toolId)}/versions?pageSize=1000${pageToken ? `&pageToken=${enc(pageToken)}` : ""}`);
      } catch (e) {
        if (e instanceof NotFoundError) return out; // nothing was ever built
        throw e;
      }
      for (const v of page.versions ?? []) out.push(`${this.#cfg.toolsRepository}/${toolId}@${v.name.slice(v.name.lastIndexOf("/") + 1)}`);
      pageToken = page.nextPageToken;
    } while (pageToken);
    return out;
  }

  /**
   * Deletes every object under sources/<id>/ and kept/<id>/ (the trailing slash keeps it to this
   * tool: another whose id starts the same lives under its own folder), then the tool's image package.
   */
  async forget(toolId: string) {
    serviceId(toolId); // validates the id
    const bucket = `https://storage.googleapis.com/storage/v1/b/${this.#cfg.sourcesBucket}/o`;
    for (const prefix of [`sources/${toolId}/`, `kept/${toolId}/`]) {
      let pageToken: string | undefined;
      do {
        const page = await this.#call<{ items?: { name: string }[]; nextPageToken?: string }>(
          "GET", `${bucket}?prefix=${enc(prefix)}&fields=items(name),nextPageToken${pageToken ? `&pageToken=${enc(pageToken)}` : ""}`);
        for (const { name } of page.items ?? []) {
          try {
            await this.#call("DELETE", `${bucket}/${enc(name)}`);
          } catch (e) {
            if (!(e instanceof NotFoundError)) throw e; // gone already (the cleanup rule, or another try)
          }
        }
        pageToken = page.nextPageToken;
      } while (pageToken);
    }
    let op: { name?: string; done?: boolean; error?: { message?: string } };
    try {
      op = await this.#call("DELETE", `${this.#registry}/packages/${enc(toolId)}`);
    } catch (e) {
      if (e instanceof NotFoundError) return; // no images, or gone already
      throw e;
    }
    for (let i = 0; !op.done && op.name; i++) {
      if (i > 120) throw new Error(`Deleting ${toolId}'s images is taking too long (${op.name}); run cleanup again later.`);
      await new Promise((r) => setTimeout(r, 1000));
      op = await this.#call("GET", `https://artifactregistry.googleapis.com/v1/${op.name}`);
    }
    if (op.error) throw new Error(`Couldn't delete ${toolId}'s images: ${op.error.message ?? "unknown error"}`);
  }

  /** Cloud Build writes the log to the logs bucket as the build runs. */
  async log(buildId: string) {
    if (!BUILD_ID.test(buildId)) throw new NotFoundError(`Not a build: ${buildId}`);
    const res = await this.#fetch(`https://storage.googleapis.com/storage/v1/b/${this.#cfg.logsBucket}/o/${enc(`log-${buildId}.txt`)}?alt=media`);
    if (!res.ok) return "";
    const text = await res.text();
    return text.length > MAX_LOG_CHARS ? `… (earlier lines left out)\n${text.slice(-MAX_LOG_CHARS)}` : text;
  }
}
