import { randomBytes } from "node:crypto";
import { NotFoundError, PREVIEWS_KEPT, type DeployInput, type InvokeCall, type Revision, type Runtime, type ToolStatus } from "@kuriko/adapter-core";
import { ACCOUNT, AwsApiError, REGION, type AwsRestCall } from "./api.ts";
import type { CredentialSource } from "./credentials.ts";
import { sign, uriEncode } from "./sigv4.ts";

export interface AwsRuntimeConfig {
  region: string;
  /** The install's own account id. */
  account: string;
  /** Starts every tool's function name (<prefix>-tool-<id>): the gateway's role may act on those functions only. */
  prefix: string;
  /** The builder's bucket: revisions run zips from its artifacts/ (see AwsBuilder). */
  bucket: string;
  /**
   * The role every tool runs as. It must be able to do nothing but write the tools' logs: Lambda
   * gives a tool its role's credentials, in variables its code can read.
   */
  executionRole: string;
  /** The tools' log group, made beforehand with its companion <logGroup>.local; the role may write only to those. */
  logGroup: string;
  /**
   * An egress network connector (its versioned ARN) into subnets with no way out, for installs that
   * keep tools off the internet. Without it, tools can reach the internet.
   */
  egressConnector?: string;
  /** Longest a request to a tool may take (default 300 seconds; at most 900). */
  timeoutSeconds?: number;
  /** Newest revisions that keep a preview endpoint, besides the live one (default PREVIEWS_KEPT). */
  previewsKept?: number;
  /** Revisions a tool keeps, the live one and the one rollback goes back to among them; older ones are deleted (default 40: Web Functions allow 50). */
  revisionsKept?: number;
  /** How long to wait for a revision or endpoint to become ready (default 3 minutes). */
  timeoutMs?: number;
}

interface RevisionSummary {
  revisionId: string;
  description?: string;
  state: "Pending" | "Active" | "Failed";
  stateReason?: string;
  createdAt: string;
}
interface RevisionDetail extends RevisionSummary {
  errors?: { attribute: string; errorCode: string; errorMessage: string }[] | null;
}
interface Endpoint {
  endpointName: string;
  domainName: string;
  revisionWeights: { revisionId: string; weight: number }[];
  state: "Pending" | "Active" | "Failed" | "Deleting";
  stateReason?: string;
  updateStatus?: "InProgress" | "Successful" | "Failed";
  updateStatusReason?: string;
  createdAt: string;
}

type RevisionConfig = { description: string; buildConfig: object; serviceConfig: object };

const API = "/2025-03-07";
/** Revisions that have been live, oldest first, space-separated; the last is live now. A tag on the function. */
const PROMOTIONS = "kuriko-promotions";
const TOOL_TAG = "kuriko-tool";
/** Kuriko's own rule for tool ids (the gateway's register_tool): lowercase slugs of up to 40 characters. */
const TOOL_ID = /^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$/;
const PREFIX = /^[a-z]([a-z0-9-]{0,18}[a-z0-9])?$/;
/** What Web Functions name revisions (rev-pcptn): checked before one goes into a path. */
const REVISION_ID = /^[A-Za-z0-9-]{1,64}$/;
const LIVE = "live";
const PREVIEW = /^p-[0-9a-f]{8}$/;
/** Tag values hold 256 characters: the history keeps as many of the newest ids as fit. */
const TAG_MAX = 256;
const RUNTIME = "nodejs24.x";
/** pack.ts's launcher: starts the tool's server as its image's command did, on the port Lambda gives it. */
const ENTRYPOINT = ".kuriko/launch.mjs";
/** Variables Lambda sets or reserves: a tool's env can't name them. */
const RESERVED = /^(AWS_|LAMBDA_|_HANDLER$|_X_AMZN|PORT$|NODE_OPTIONS$)/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Each tool is one Lambda Web Function, <prefix>-tool-<id>. Every deploy is a new revision (which
 * never changes) with its own preview endpoint, p-<8 hex>. The tool's own address is a second endpoint,
 * "live", made by the first promote and pointed at one revision at a time: it never follows new
 * revisions, so a deploy never touches live traffic. Promote points it at a revision; rollback points
 * it back at the one live before (the function's kuriko-promotions tag). Only the newest previews keep
 * an endpoint (a function has at most 10), and only the newest revisions are kept (at most 50).
 *
 * Only Kuriko reaches a tool: every endpoint takes IAM-signed requests only, and the gateway's role is
 * the one allowed to invoke tools' functions. Lambda strips the signature before the tool sees the
 * request. Tools run as a role that can only write their logs.
 */
export class AwsRuntime implements Runtime {
  readonly #call: AwsRestCall;
  readonly #credentials: CredentialSource;
  readonly #cfg: AwsRuntimeConfig;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #artifact: RegExp;
  /** Endpoint hosts known to be this install's tools', for invokeHeaders. */
  readonly #hosts = new Set<string>();
  #refreshing: Promise<void> | null = null;
  #refreshedAt = 0;

  constructor(call: AwsRestCall, credentials: CredentialSource, cfg: AwsRuntimeConfig, o: { sleep?: (ms: number) => Promise<void> } = {}) {
    if (!REGION.test(cfg.region)) throw new Error(`Not an AWS region: "${cfg.region}"`);
    if (!ACCOUNT.test(cfg.account)) throw new Error(`Not an AWS account id: "${cfg.account}"`);
    if (!PREFIX.test(cfg.prefix)) throw new Error(`The tools' prefix must be a lowercase slug of at most 20 characters: "${cfg.prefix}"`);
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(cfg.bucket)) throw new Error(`Not a bucket Kuriko uses: "${cfg.bucket}"`);
    if (!new RegExp(`^arn:aws[a-z-]*:iam::${cfg.account}:role/[A-Za-z0-9+=,.@_/-]+$`).test(cfg.executionRole)) throw new Error(`The tools' role must be a role in the install's account: "${cfg.executionRole}"`);
    if (!/^[A-Za-z0-9_\-/.#]{1,500}$/.test(cfg.logGroup) || cfg.logGroup.startsWith("aws/")) throw new Error(`Not a log group Kuriko uses: "${cfg.logGroup}"`);
    if (cfg.egressConnector && !new RegExp(`^arn:aws[a-z-]*:lambda:${cfg.region}:${cfg.account}:network-connector:[A-Za-z0-9_-]+:[0-9]+$`).test(cfg.egressConnector))
      throw new Error(`The egress connector must be a versioned network connector in the install's account and region: "${cfg.egressConnector}"`);
    const timeout = cfg.timeoutSeconds ?? 300;
    if (!Number.isInteger(timeout) || timeout < 3 || timeout > 900) throw new Error(`A tool's request timeout is 3 to 900 seconds, not ${timeout}`);
    this.#call = call;
    this.#credentials = credentials;
    this.#cfg = cfg;
    this.#sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#artifact = new RegExp(`^s3://${cfg.bucket}/(artifacts/([a-z](?:[a-z0-9-]*[a-z0-9])?)/([0-9a-f]{64})\\.zip)@sha256:([0-9a-f]{64})$`);
  }

  /** The function a tool runs as. */
  functionName(toolId: string) {
    if (!TOOL_ID.test(toolId)) throw new Error(`Tool id must be a lowercase slug of at most 40 characters: ${toolId}`);
    return `${this.#cfg.prefix}-tool-${toolId}`;
  }

  #fn(toolId: string) {
    return `${API}/web-functions/${this.functionName(toolId)}`;
  }

  #arn(toolId: string) {
    return `arn:aws:lambda:${this.#cfg.region}:${this.#cfg.account}:web-function/${this.functionName(toolId)}`;
  }

  #api<T>(method: string, path: string, body?: object) {
    return this.#call<T>("lambda", this.#cfg.region, method, path, body).catch((e: unknown) => {
      if (e instanceof AwsApiError && e.type === "ResourceNotFoundException") throw new NotFoundError(e.message);
      throw e;
    });
  }

  /** The function's tags, or null if there's no function; never another tool's (a tag names whose it is). */
  async #tags(toolId: string): Promise<Record<string, string> | null> {
    let tags: Record<string, string>;
    try {
      // ListTags and TagResource name the field "Tags" on the wire (CreateWebFunction says "tags").
      tags = (await this.#api<{ Tags?: Record<string, string> }>("GET", `${API}/tags/${uriEncode(this.#arn(toolId))}`)).Tags ?? {};
    } catch (e) {
      if (e instanceof NotFoundError) return null;
      throw e;
    }
    if (tags[TOOL_TAG] !== toolId) throw new Error(`${this.functionName(toolId)} isn't Kuriko's function for tool ${toolId} (its ${TOOL_TAG} tag is ${JSON.stringify(tags[TOOL_TAG] ?? null)})`);
    return tags;
  }

  async #page<T>(path: string, key: string): Promise<T[]> {
    const out: T[] = [];
    let nextToken: string | undefined;
    do {
      const page: Record<string, unknown> & { nextToken?: string } = await this.#api("POST", path, { maxResults: 50, ...(nextToken ? { nextToken } : {}) });
      out.push(...((page[key] as T[] | undefined) ?? []));
      nextToken = page.nextToken;
    } while (nextToken);
    return out;
  }

  #revisions(toolId: string) {
    return this.#page<RevisionSummary>(`${this.#fn(toolId)}/list-revisions`, "revisions");
  }

  async #endpoints(toolId: string) {
    const all = await this.#page<Endpoint>(`${this.#fn(toolId)}/list-endpoints`, "endpoints");
    for (const e of all) this.#hosts.add(e.domainName);
    return all;
  }

  async #revision(toolId: string, id: string) {
    if (!REVISION_ID.test(id)) throw new NotFoundError(`No revision "${id}"`);
    return this.#api<RevisionDetail>("GET", `${this.#fn(toolId)}/revisions/${id}`).catch((e: unknown) => {
      // Lambda answers an id that isn't in its own form ("rev-…") as invalid, not missing: either way, no such revision.
      if (e instanceof AwsApiError && e.type === "ValidationException") throw new NotFoundError(`No revision "${id}" (${e.message})`);
      throw e;
    });
  }

  /**
   * The build artifact a revision runs, as Build.image named it, from the revision's description:
   * the zip's key, which revision listings include (so status needn't read each revision).
   */
  #image(description: string | undefined) {
    const m = /^artifacts\/[a-z0-9-]+\/([0-9a-f]{64})\.zip$/.exec(description ?? "");
    return m ? `s3://${this.#cfg.bucket}/${m[0]}@sha256:${m[1]}` : "";
  }

  async #status(toolId: string): Promise<ToolStatus> {
    const [summaries, endpoints] = await Promise.all([this.#revisions(toolId), this.#endpoints(toolId)]);
    const preview = new Map<string, string>();
    for (const e of endpoints) {
      const only = e.revisionWeights.length === 1 ? e.revisionWeights[0]!.revisionId : null;
      if (PREVIEW.test(e.endpointName) && only) preview.set(only, `https://${e.domainName}`);
    }
    const revisions: Revision[] = summaries
      .map((s) => ({ id: s.revisionId, image: this.#image(s.description), createdAt: new Date(s.createdAt), previewUrl: preview.get(s.revisionId) ?? "" }))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const live = endpoints.find((e) => e.endpointName === LIVE);
    const liveId = live?.revisionWeights.find((w) => w.weight === 100)?.revisionId;
    return { toolId, live: revisions.find((r) => r.id === liveId) ?? null, revisions, url: live ? `https://${live.domainName}` : "" };
  }

  async status(toolId: string) {
    const tags = await this.#tags(toolId);
    return tags ? this.#status(toolId) : null;
  }

  #revisionConfig(toolId: string, image: string, env: Record<string, string> = {}): RevisionConfig {
    const m = this.#artifact.exec(image);
    if (!m || m[3] !== m[4]) throw new Error(`Not a build of this install's: ${image}`);
    if (m[2] !== toolId) throw new Error(`${image} is a build of tool ${m[2]}, not ${toolId}`);
    for (const k of Object.keys(env)) if (!ENV_NAME.test(k) || RESERVED.test(k)) throw new Error(`A tool's settings can't set ${k}`);
    return {
      description: m[1]!,
      buildConfig: { codeConfig: { s3Object: { bucket: this.#cfg.bucket, key: m[1]! } }, runtimeConfig: { runtime: RUNTIME } },
      serviceConfig: {
        executionRoleArn: this.#cfg.executionRole,
        timeoutSeconds: this.#cfg.timeoutSeconds ?? 300,
        ...(this.#cfg.egressConnector ? { egressNetworkConnectorArn: this.#cfg.egressConnector } : {}),
        environmentVariables: { ...env, AWS_LAMBDA_NODEJS_ENTRYPOINT: ENTRYPOINT },
        telemetryConfig: { loggingConfig: { logGroup: this.#cfg.logGroup } },
      },
    };
  }

  #endpointConfig(name: string) {
    return { endpointName: name, endpointType: "HomeRegion", authType: "IamAuth", autoDeploymentMode: "Disabled" };
  }

  async deploy({ toolId, image, env }: DeployInput): Promise<Revision> {
    const config = this.#revisionConfig(toolId, image, env);
    const previewName = `p-${randomBytes(4).toString("hex")}`;
    let revisionId: string;
    // Whether the preview endpoint still needs making: an endpoint can only serve an Active revision.
    let needsPreview = true;
    let tags = await this.#tags(toolId);
    if (!tags) {
      // A function is made with its first revision and an endpoint: here, that revision's preview.
      // The live endpoint only comes with the first promote, so nothing deployed is live before then.
      tags = { "managed-by": "kuriko", [TOOL_TAG]: toolId, [PROMOTIONS]: "" };
      try {
        const made = await this.#api<{ revision?: { revisionId: string } }>("PUT", `${API}/web-functions`, {
          functionName: this.functionName(toolId),
          revisionConfig: config,
          endpointConfig: this.#endpointConfig(previewName),
          tags,
        });
        if (!made.revision?.revisionId) throw new Error(`${this.functionName(toolId)} was made without a revision`);
        revisionId = made.revision.revisionId;
        needsPreview = false;
      } catch (e) {
        // Two first deploys at once: the other made the function, so this one adds a revision to it.
        if (!(e instanceof AwsApiError && e.type === "ConflictException")) throw e;
        tags = (await this.#tags(toolId))!;
        revisionId = (await this.#api<{ revisionId: string }>("POST", `${this.#fn(toolId)}/revisions`, config)).revisionId;
      }
    } else {
      revisionId = (await this.#api<{ revisionId: string }>("POST", `${this.#fn(toolId)}/revisions`, config)).revisionId;
    }
    const rev = await this.#until(`revision ${revisionId} of ${toolId}`, async () => {
      const r = await this.#revision(toolId, revisionId);
      if (r.state === "Failed") throw new Error(`Revision ${revisionId} of ${toolId} failed: ${[r.stateReason, ...(r.errors ?? []).map((x) => `${x.attribute}: ${x.errorMessage}`)].filter(Boolean).join("; ")}`);
      return r.state === "Active" ? r : null;
    });
    if (needsPreview) await this.#api("PUT", `${this.#fn(toolId)}/endpoints`, { ...this.#endpointConfig(previewName), revisionWeights: [{ revisionId, weight: 100 }] });
    const endpoint = await this.#ready(toolId, previewName);
    await this.#retire(toolId, tags);
    return { id: revisionId, image: this.#image(rev.description), createdAt: new Date(rev.createdAt), previewUrl: `https://${endpoint.domainName}` };
  }

  /** Waits for an endpoint to serve what it was last told to; returns it. */
  #ready(toolId: string, name: string) {
    return this.#until(`endpoint ${name} of ${toolId}`, async () => {
      const e = await this.#api<Endpoint>("GET", `${this.#fn(toolId)}/endpoints/${name}`);
      this.#hosts.add(e.domainName);
      if (e.state === "Failed" || e.updateStatus === "Failed") throw new Error(`Endpoint ${name} of ${toolId} failed: ${e.updateStatusReason || e.stateReason}`);
      return e.state === "Active" && e.updateStatus !== "InProgress" ? e : null;
    });
  }

  async #until<T>(what: string, check: () => Promise<T | null>): Promise<T> {
    const deadline = Date.now() + (this.#cfg.timeoutMs ?? 180_000);
    for (;;) {
      const v = await check();
      if (v) return v;
      if (Date.now() > deadline) throw new Error(`${what} still isn't ready`);
      await this.#sleep(2000);
    }
  }

  /**
   * Deletes the endpoints of all but the newest previews, then the oldest revisions past the limit:
   * never one an endpoint serves, nor the one rollback would go back to.
   */
  async #retire(toolId: string, tags: Record<string, string>) {
    const endpoints = await this.#endpoints(toolId);
    const previews = endpoints.filter((e) => PREVIEW.test(e.endpointName)).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const gone = previews.slice(this.#cfg.previewsKept ?? PREVIEWS_KEPT);
    for (const e of gone) await this.#api("DELETE", `${this.#fn(toolId)}/endpoints/${e.endpointName}`).catch(ignoreNotFound);

    const served = new Set(endpoints.filter((e) => !gone.includes(e)).flatMap((e) => e.revisionWeights.map((w) => w.revisionId)));
    for (const id of promotions(tags).slice(-2)) served.add(id);
    const revisions = (await this.#revisions(toolId)).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    // Those always stay, and count toward the limit; the newest others fill the rest of it.
    let room = (this.#cfg.revisionsKept ?? 40) - revisions.filter((r) => served.has(r.revisionId)).length;
    for (const r of revisions) {
      if (served.has(r.revisionId) || room-- > 0 || !REVISION_ID.test(r.revisionId)) continue;
      await this.#api("DELETE", `${this.#fn(toolId)}/revisions/${r.revisionId}`).catch(ignoreNotFound);
    }
  }

  async promote(toolId: string, revisionId: string) {
    const tags = await this.#tags(toolId);
    if (!tags) throw new NotFoundError(`No tool "${toolId}"`);
    await this.#revision(toolId, revisionId);
    const history = fit([...promotions(tags), revisionId]);
    await this.#route(toolId, revisionId, history);
    return this.#status(toolId);
  }

  async rollback(toolId: string) {
    const tags = await this.#tags(toolId);
    if (!tags) throw new NotFoundError(`No tool "${toolId}"`);
    const history = promotions(tags);
    const previous = history.at(-2);
    if (!previous) throw new Error(`Tool "${toolId}" has no earlier live revision to roll back to`);
    try {
      await this.#revision(toolId, previous);
    } catch (e) {
      if (e instanceof NotFoundError) throw new Error(`Tool "${toolId}"'s earlier live revision is gone`);
      throw e;
    }
    const back = history.slice(0, -1);
    await this.#route(toolId, previous, back);
    return this.#status(toolId);
  }

  /** Points the live endpoint (making it, the first time) at `revisionId` alone, and records the history. */
  async #route(toolId: string, revisionId: string, history: string[]) {
    const weights = [{ revisionId, weight: 100 }];
    try {
      await this.#api("PATCH", `${this.#fn(toolId)}/endpoints/${LIVE}`, { revisionWeights: weights, autoDeploymentMode: "Disabled" });
    } catch (e) {
      if (!(e instanceof NotFoundError)) throw e;
      await this.#api("PUT", `${this.#fn(toolId)}/endpoints`, { ...this.#endpointConfig(LIVE), revisionWeights: weights });
    }
    await this.#api("POST", `${API}/tags/${uriEncode(this.#arn(toolId))}`, { Tags: { [PROMOTIONS]: history.join(" ") } });
    await this.#ready(toolId, LIVE);
  }

  /**
   * Signs a request to a tool's endpoint (live or preview) for exactly this method and address. The
   * body isn't signed, so it can stream. Only this install's tools' endpoints are signed for.
   */
  async invokeHeaders({ method, url }: InvokeCall): Promise<Record<string, string>> {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.port || !u.hostname.endsWith(`.lambda-web.${this.#cfg.region}.on.aws`)) throw new Error(`Not a tool's address: ${url}`);
    if (!this.#hosts.has(u.hostname)) await this.#refreshHosts();
    if (!this.#hosts.has(u.hostname)) throw new Error(`Not one of this install's tools: ${u.hostname}`);
    const { headers } = sign(
      { method, host: u.hostname, path: u.pathname, query: u.search.slice(1), payloadHash: "UNSIGNED-PAYLOAD" },
      await this.#credentials(),
      { region: this.#cfg.region, service: "lambda", contentSha256Header: true },
    );
    return headers;
  }

  /** Learns every endpoint of this install's tools (at most once every 10 seconds, however many ask). */
  #refreshHosts() {
    if (this.#refreshing) return this.#refreshing;
    if (Date.now() - this.#refreshedAt < 10_000) return Promise.resolve();
    this.#refreshing = (async () => {
      try {
        const functions = await this.#page<{ functionName: string }>(`${API}/web-functions`, "functions");
        const start = `${this.#cfg.prefix}-tool-`;
        for (const f of functions) {
          const id = f.functionName.slice(start.length);
          if (f.functionName.startsWith(start) && TOOL_ID.test(id)) await this.#endpoints(id).catch(() => {});
        }
      } finally {
        this.#refreshedAt = Date.now();
        this.#refreshing = null;
      }
    })();
    return this.#refreshing;
  }

  async destroy(toolId: string) {
    // Never another tool's function, even one that took this one's name.
    if (!(await this.#tags(toolId))) return;
    await this.#api("DELETE", this.#fn(toolId)).catch(ignoreNotFound);
    await this.#until(`deleting ${toolId}`, async () => ((await this.#tags(toolId).catch((e) => (e instanceof NotFoundError ? null : Promise.reject(e)))) ? null : true));
  }
}

function ignoreNotFound(e: unknown) {
  if (!(e instanceof NotFoundError)) throw e;
}

function promotions(tags: Record<string, string>): string[] {
  return (tags[PROMOTIONS] ?? "").split(" ").filter((s) => REVISION_ID.test(s));
}

/** The newest ids that fit in a tag value. Rollback only needs the last two. */
function fit(ids: string[]) {
  const out: string[] = [];
  for (let i = ids.length - 1, len = 0; i >= 0; i--) {
    len += ids[i]!.length + (out.length ? 1 : 0);
    if (len > TAG_MAX) break;
    out.unshift(ids[i]!);
  }
  return out;
}
