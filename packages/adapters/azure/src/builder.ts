import { randomBytes } from "node:crypto";
import { NotFoundError, UPLOAD_HEADERS, type Build, type Builder } from "@kuriko/adapter-core";
import { registryApi, registryData, type AcrRun } from "./acr.ts";
import { BlobContainer } from "./blob.ts";
import { tokenSource, type TokenSource } from "./token.ts";

export interface AzureBuilderConfig {
  subscription: string;
  resourceGroup: string;
  /** The registry that holds tools' images, and only those: a build can push anywhere in it. */
  registry: string;
  /** The storage account and container that hold uploaded sources (Terraform deletes sources/ after 3 days). */
  storageAccount: string;
  sourcesContainer: string;
  /** For tests: where tokens come from (default: managed identity, else az), how Azure is reached, and the time. */
  token?: TokenSource;
  fetch?: typeof fetch;
  now?: () => number;
}

/** How long an upload link works. */
const UPLOAD_TTL_MS = 30 * 60_000;
/** How long the build's own link to the source works: the build's timeout, plus time in the queue. */
const BUILD_SOURCE_TTL_MS = 60 * 60_000;
const BUILD_TIMEOUT_S = 900;
const LOG_TAIL_LINES = 80;
const MAX_LOG_CHARS = 200_000;
/** Tool ids as they name a registry repository and a blob folder. */
const TOOL = /^[a-z](?:[a-z0-9-]*[a-z0-9])?$/;
const SOURCE = /^sources\/([a-z](?:[a-z0-9-]*[a-z0-9])?)\/([0-9a-f]{16})\.tgz$/;
/** ACR run ids: a couple of letters and a counter (db1, ca12). */
const RUN_ID = /^[a-z0-9]{2,20}$/;
const RUNNING = new Set(["Queued", "Started", "Running"]);
const UNPACK_HINT =
  "Azure couldn't unpack the uploaded source. Pack it with tar --no-xattrs: macOS tar otherwise adds headers Azure can't read.";

const tool = (toolId: string) => {
  if (!TOOL.test(toolId)) throw new NotFoundError(`Not a tool id: ${toolId}`);
  return toolId;
};
/** Where a source that built is kept: outside sources/, so the cleanup rule never reaches it. */
const kept = (sourceId: string) => sourceId.replace(/^sources\//, "kept/");

/**
 * ACR Tasks in the customer's subscription. Source arrives through a link that can create one blob and
 * nothing else, so the gateway never handles the bytes. Each build is a quick run: `docker build` on
 * Microsoft's build machines, from a short-lived read link to that blob, pushing one image to the
 * tools' registry. The build has no identity of its own, and its steps can't see the registry's login
 * (both checked by the adapter contract against real Azure).
 */
export class AzureBuilder implements Builder {
  readonly #blobs: BlobContainer;
  readonly #arm: ReturnType<typeof registryApi>;
  readonly #registry: ReturnType<typeof registryData>;
  readonly #fetch: typeof fetch;

  constructor(config: AzureBuilderConfig) {
    const cfg = { ...config, token: config.token ?? tokenSource(process.env) };
    this.#blobs = new BlobContainer({ account: cfg.storageAccount, container: cfg.sourcesContainer, token: cfg.token, ...(cfg.fetch ? { fetch: cfg.fetch } : {}), ...(cfg.now ? { now: cfg.now } : {}) });
    this.#arm = registryApi({ subscription: cfg.subscription, resourceGroup: cfg.resourceGroup, registry: cfg.registry, token: cfg.token, ...(cfg.fetch ? { fetch: cfg.fetch } : {}) });
    this.#registry = registryData({ loginServer: this.#arm.loginServer, token: cfg.token, ...(cfg.fetch ? { fetch: cfg.fetch } : {}) });
    this.#fetch = cfg.fetch ?? fetch;
  }

  async createUpload(toolId: string) {
    const sourceId = `sources/${tool(toolId)}/${randomBytes(8).toString("hex")}.tgz`;
    // "c": the link creates this one blob and can't replace it once it exists.
    const { url, expiresAt } = await this.#blobs.link(sourceId, "c", UPLOAD_TTL_MS);
    return { sourceId, url, headers: { ...UPLOAD_HEADERS, "x-ms-blob-type": "BlockBlob" }, expiresAt };
  }

  async uploaded(sourceId: string) {
    if (!SOURCE.test(sourceId)) throw new NotFoundError(`Not a source: ${sourceId}`);
    return this.#blobs.size(sourceId);
  }

  async start(toolId: string, sourceId: string): Promise<Build> {
    const m = SOURCE.exec(sourceId);
    if (!m || m[1] !== tool(toolId)) throw new NotFoundError(`Not a source for ${toolId}: ${sourceId}`);
    if ((await this.uploaded(sourceId)) === null) throw new NotFoundError(`Nothing uploaded yet for ${sourceId}`);
    // The build reads the source through its own short-lived link, to this one blob only. Microsoft
    // says ACR may log URLs it's given; this one reads one tool's source, for an hour.
    const { url: source } = await this.#blobs.link(sourceId, "r", BUILD_SOURCE_TTL_MS);
    const run = await this.#arm.scheduleRun({
      type: "DockerBuildRequest",
      imageNames: [`${toolId}:${m[2]}`],
      isPushEnabled: true,
      noCache: false,
      dockerFilePath: "Dockerfile",
      sourceLocation: source,
      platform: { os: "Linux", architecture: "amd64" },
      agentConfiguration: { cpu: 2 },
      timeout: BUILD_TIMEOUT_S,
      isArchiveEnabled: false,
    });
    return this.#toBuild(run);
  }

  async status(buildId: string) {
    if (!RUN_ID.test(buildId)) throw new NotFoundError(`Not a build: ${buildId}`);
    return this.#toBuild({ runId: buildId, ...(await this.#arm.run(buildId)) });
  }

  async #toBuild(r: AcrRun): Promise<Build> {
    const id = r.runId!;
    if (!r.status || RUNNING.has(r.status)) return { id, state: "running" };
    const pushed = r.outputImages?.[0];
    if (r.status === "Succeeded" && pushed?.digest && pushed.registry === this.#arm.loginServer && pushed.repository)
      return { id, state: "succeeded", image: `${pushed.registry}/${pushed.repository}@${pushed.digest}` };
    const tail = (await this.log(id)).trimEnd().split("\n").slice(-LOG_TAIL_LINES).join("\n");
    // ACR says this when it can't unpack the archive too, not only when it can't download it.
    const hint = /failed to download context/i.test(tail) ? UNPACK_HINT : "";
    return { id, state: "failed", log: [tail, hint, `Build ${r.status.toLowerCase()}`].filter(Boolean).join("\n") };
  }

  /**
   * ACR keeps the log on Microsoft's storage and hands out a link to it. That link is the only thing
   * fetched without Kuriko's identity, and only from Azure Blob Storage.
   */
  async log(buildId: string) {
    if (!RUN_ID.test(buildId)) throw new NotFoundError(`Not a build: ${buildId}`);
    const link = await this.#arm.logLink(buildId).catch(() => "");
    let u: URL;
    try {
      u = new URL(link);
    } catch {
      return "";
    }
    if (u.protocol !== "https:" || !u.hostname.endsWith(".blob.core.windows.net") || u.username || u.password) return "";
    const res = await this.#fetch(u, { redirect: "error", signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (!res?.ok) return "";
    const text = await res.text();
    return text.length > MAX_LOG_CHARS ? `… (earlier lines left out)\n${text.slice(-MAX_LOG_CHARS)}` : text;
  }

  /** Copies the upload to kept/, which the cleanup rule (sources/ only) leaves alone. A kept source is never replaced. */
  async keep(sourceId: string) {
    if (!SOURCE.test(sourceId)) throw new NotFoundError(`Not a source: ${sourceId}`);
    if ((await this.#blobs.size(kept(sourceId))) !== null) return; // already kept
    await this.#blobs.copyNew(sourceId, kept(sourceId));
  }

  async source(sourceId: string) {
    if (!SOURCE.test(sourceId)) throw new NotFoundError(`Not a source: ${sourceId}`);
    return (await this.#blobs.get(kept(sourceId))) ?? (await this.#blobs.get(sourceId));
  }

  async images(toolId: string) {
    const repo = tool(toolId);
    return (await this.#registry.digests(repo)).map((d) => `${this.#arm.loginServer}/${repo}@${d}`);
  }

  /**
   * Deletes every blob under sources/<id>/ and kept/<id>/ (the trailing slash keeps it to this tool),
   * then the tool's repository. Another tool whose id starts the same has its own folder and repository.
   */
  async forget(toolId: string) {
    const repo = tool(toolId);
    for (const prefix of [`sources/${repo}/`, `kept/${repo}/`]) for (const name of await this.#blobs.list(prefix)) await this.#blobs.delete(name);
    await this.#registry.deleteRepository(repo);
  }
}
