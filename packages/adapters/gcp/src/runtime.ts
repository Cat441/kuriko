import { randomBytes } from "node:crypto";
import { GoogleAuth, type IdTokenClient } from "google-auth-library";
import { NotFoundError, PREVIEWS_KEPT, type DeployInput, type InvokeCall, type Revision, type Runtime, type ToolStatus } from "@kuriko/adapter-core";
import type { Call } from "./api.ts";

export interface GcpRuntimeConfig {
  project: string;
  region: string;
  /** Identity every tool runs as. It should have no roles: tools reach data only through the gateway. */
  toolServiceAccount: string;
  /**
   * The subnet every tool's traffic leaves through (projects/<p>/regions/<r>/subnetworks/<name>). Its
   * network has no way out (no NAT, egress denied), so a tool's server can't send what it's given
   * anywhere: data reaches tools only through the gateway, and leaves only to the person's browser.
   */
  toolSubnetwork: string;
  /** Served at a tool's URL until its first promote. */
  placeholderImage: string;
  /** How long to wait for a Cloud Run change to finish. */
  timeoutMs?: number;
  /** Newest revisions that keep a preview tag, besides the live one (default PREVIEWS_KEPT). */
  previewsKept?: number;
}

type TrafficTarget = { type?: string; revision?: string; percent?: number; tag?: string; uri?: string };
interface Service {
  name: string;
  uri?: string;
  etag?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  template: {
    revision?: string;
    serviceAccount?: string;
    containers: { image: string; env?: { name: string; value: string }[] }[];
    scaling?: { minInstanceCount?: number; maxInstanceCount?: number };
    vpcAccess?: { egress: "ALL_TRAFFIC" | "PRIVATE_RANGES_ONLY"; networkInterfaces: { subnetwork: string }[] };
  };
  traffic?: TrafficTarget[];
  trafficStatuses?: TrafficTarget[];
}
interface CloudRunRevision {
  name: string;
  createTime: string;
  containers?: { image: string }[];
}
interface Operation {
  name: string;
  done?: boolean;
  error?: { code: number; message: string };
}

const RUN = "https://run.googleapis.com/v2";
const BY_REVISION = "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION";
/** Revisions that have been live, oldest first; the last is live now. Kept on the service itself. */
const PROMOTIONS = "kuriko.dev/promotions";
const MAX_HISTORY = 50;
const TOOL_ID = /^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$/;

/** Cloud Run service name for a tool. Tool ids are slugs Kuriko assigns; anything else is refused. */
export function serviceId(toolId: string) {
  if (!TOOL_ID.test(toolId)) throw new Error(`Tool id must be a lowercase slug of at most 40 characters: ${toolId}`);
  return `tool-${toolId}`;
}

/**
 * Each tool is one Cloud Run service. Every deploy is a new revision with 0% traffic and its own tag
 * (the tag's URL is the preview). Promote pins 100% of traffic to one revision; rollback pins it
 * back to the one live before. Until the first promote, a placeholder revision holds the traffic,
 * so nothing a builder deploys is reachable at the tool's URL until it is published.
 */
export class GcpRuntime implements Runtime {
  readonly #call: Call;
  readonly #cfg: GcpRuntimeConfig;
  readonly #auth = new GoogleAuth();
  readonly #idTokens = new Map<string, Promise<IdTokenClient>>();

  constructor(call: Call, cfg: GcpRuntimeConfig) {
    this.#call = call;
    this.#cfg = cfg;
  }

  get #parent() {
    return `projects/${this.#cfg.project}/locations/${this.#cfg.region}`;
  }
  #name(toolId: string) {
    return `${this.#parent}/services/${serviceId(toolId)}`;
  }
  #placeholder(toolId: string) {
    return `${serviceId(toolId)}-placeholder`;
  }

  async #wait(op: Operation) {
    const deadline = Date.now() + (this.#cfg.timeoutMs ?? 300_000);
    let cur = op;
    while (!cur.done) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${op.name}`);
      await new Promise((r) => setTimeout(r, 1500));
      cur = await this.#call<Operation>("GET", `${RUN}/${op.name}`);
    }
    if (cur.error) throw new Error(`Cloud Run: ${cur.error.message}`);
  }

  async #get(toolId: string): Promise<Service | null> {
    try {
      return await this.#call<Service>("GET", `${RUN}/${this.#name(toolId)}`);
    } catch (e) {
      if (e instanceof NotFoundError) return null;
      throw e;
    }
  }

  async #update(svc: Service) {
    // The etag makes concurrent changes fail rather than overwrite each other.
    const { trafficStatuses: _ignored, uri: _uri, ...body } = svc;
    await this.#wait(await this.#call<Operation>("PATCH", `${RUN}/${svc.name}`, body));
  }

  #template(toolId: string, revision: string, image: string, env: Record<string, string> = {}): Service["template"] {
    return {
      revision,
      serviceAccount: this.#cfg.toolServiceAccount,
      containers: [{ image, env: Object.entries(env).map(([name, value]) => ({ name, value })) }],
      scaling: { maxInstanceCount: 5 },
      // Every request out goes into the tools' network, which leads nowhere (security review S6).
      vpcAccess: { egress: "ALL_TRAFFIC", networkInterfaces: [{ subnetwork: this.#cfg.toolSubnetwork }] },
    };
  }

  async #create(toolId: string) {
    const placeholder = this.#placeholder(toolId);
    const op = await this.#call<Operation>("POST", `${RUN}/${this.#parent}/services?serviceId=${serviceId(toolId)}`, {
      labels: { "managed-by": "kuriko", "kuriko-tool": toolId },
      annotations: { [PROMOTIONS]: "[]" },
      template: this.#template(toolId, placeholder, this.#cfg.placeholderImage),
      traffic: [{ type: BY_REVISION, revision: placeholder, percent: 100 }],
    });
    await this.#wait(op);
    return (await this.#get(toolId))!;
  }

  async #revisions(toolId: string): Promise<CloudRunRevision[]> {
    const out: CloudRunRevision[] = [];
    let page = "";
    do {
      const res = await this.#call<{ revisions?: CloudRunRevision[]; nextPageToken?: string }>(
        "GET",
        `${RUN}/${this.#name(toolId)}/revisions?pageSize=100${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`,
      );
      out.push(...(res.revisions ?? []));
      page = res.nextPageToken ?? "";
    } while (page);
    const placeholder = this.#placeholder(toolId);
    return out.filter((r) => short(r.name) !== placeholder);
  }

  async #status(toolId: string, svc: Service): Promise<ToolStatus> {
    const uris = new Map((svc.trafficStatuses ?? []).filter((t) => t.tag && t.uri).map((t) => [t.tag!, t.uri!]));
    const revisions: Revision[] = (await this.#revisions(toolId))
      .map((r) => {
        const id = short(r.name);
        return { id, image: r.containers?.[0]?.image ?? "", createdAt: new Date(r.createTime), previewUrl: uris.get(tagFor(id)) ?? "" };
      })
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const liveId = promotions(svc).at(-1);
    return { toolId, live: revisions.find((r) => r.id === liveId) ?? null, revisions, url: svc.uri ?? "" };
  }

  async deploy({ toolId, image, env }: DeployInput): Promise<Revision> {
    const svc = (await this.#get(toolId)) ?? (await this.#create(toolId));
    const id = `${serviceId(toolId)}-${randomBytes(4).toString("hex")}`;
    // Live traffic stays exactly as it is; the new revision only gets a tag, and the oldest previews
    // lose theirs (see PREVIEWS_KEPT).
    const traffic = pinned(svc);
    traffic.push({ type: BY_REVISION, revision: id, percent: 0, tag: tagFor(id) });
    const created = await this.#created(toolId);
    created.set(id, Number.MAX_SAFE_INTEGER); // newest, whatever the clocks say
    await this.#update({ ...svc, template: this.#template(toolId, id, image, env), traffic: this.#retire(traffic, created) });
    const rev = (await this.#status(toolId, (await this.#get(toolId))!)).revisions.find((r) => r.id === id);
    if (!rev) throw new Error(`Revision ${id} was not created`);
    return rev;
  }

  async promote(toolId: string, revisionId: string) {
    const svc = await this.#get(toolId);
    if (!svc) throw new NotFoundError(`No tool "${toolId}"`);
    if (!(await this.#revisions(toolId)).some((r) => short(r.name) === revisionId)) throw new NotFoundError(`No revision "${revisionId}"`);
    const history = [...promotions(svc), revisionId].slice(-MAX_HISTORY);
    await this.#route(toolId, svc, revisionId, history);
    return this.#status(toolId, (await this.#get(toolId))!);
  }

  async rollback(toolId: string) {
    const svc = await this.#get(toolId);
    if (!svc) throw new NotFoundError(`No tool "${toolId}"`);
    const history = promotions(svc);
    const previous = history.at(-2);
    if (!previous) throw new Error(`Tool "${toolId}" has no earlier live revision to roll back to`);
    await this.#route(toolId, svc, previous, history.slice(0, -1));
    return this.#status(toolId, (await this.#get(toolId))!);
  }

  /** All traffic to `revision`; the newest other revisions keep their tags (preview URLs) at 0%. */
  async #route(toolId: string, svc: Service, revision: string, history: string[]) {
    const traffic = pinned(svc).map((t) => ({ ...t, percent: t.revision === revision ? 100 : 0 }));
    if (!traffic.some((t) => t.revision === revision)) traffic.push({ type: BY_REVISION, revision, percent: 100, tag: tagFor(revision) });
    // The placeholder only holds traffic until something is published.
    const kept = this.#retire(traffic, await this.#created(toolId));
    await this.#update({ ...svc, annotations: { ...svc.annotations, [PROMOTIONS]: JSON.stringify(history) }, traffic: kept });
  }

  /** When each of a tool's revisions was made, for telling the newest previews from the oldest. */
  async #created(toolId: string) {
    return new Map((await this.#revisions(toolId)).map((r) => [short(r.name), new Date(r.createTime).getTime()]));
  }

  /**
   * Traffic with only the newest previews still tagged. Whatever takes traffic is kept as it is; a
   * 0% revision keeps its entry only while it keeps its tag (a revision needn't be in the traffic
   * list to be promoted later).
   */
  #retire(traffic: (TrafficTarget & { percent: number })[], created: Map<string, number>) {
    const keep = this.#cfg.previewsKept ?? PREVIEWS_KEPT;
    const newest = traffic
      .filter((t) => t.percent === 0 && t.tag && t.revision)
      .sort((a, b) => (created.get(b.revision!) ?? 0) - (created.get(a.revision!) ?? 0))
      .slice(0, keep)
      .map((t) => t.revision);
    return traffic.filter((t) => t.percent > 0 || (t.tag && newest.includes(t.revision)));
  }

  async status(toolId: string) {
    const svc = await this.#get(toolId);
    return svc ? this.#status(toolId, svc) : null;
  }

  /**
   * A Google ID token for the tool's service, as this identity (the gateway's service account,
   * which holds run.developer). Cloud Run checks it before the request reaches the tool. The client
   * caches and refreshes the token.
   */
  async invokeHeaders({ url }: InvokeCall) {
    const audience = invokeAudience(url);
    let client = this.#idTokens.get(audience);
    if (!client) this.#idTokens.set(audience, (client = this.#auth.getIdTokenClient(audience)));
    const h = await (await client).getRequestHeaders();
    const authorization = h.get("authorization");
    if (!authorization) throw new Error(`No ID token for ${audience}`);
    return { authorization };
  }

  async destroy(toolId: string) {
    try {
      await this.#wait(await this.#call<Operation>("DELETE", `${RUN}/${this.#name(toolId)}`));
    } catch (e) {
      if (!(e instanceof NotFoundError)) throw e;
    }
  }
}

/**
 * Cloud Run only accepts the service's own address as an ID token's audience, also for requests
 * to a tagged revision: https://r-1a2b---tool-x-abc-nw.a.run.app is called with audience
 * https://tool-x-abc-nw.a.run.app.
 */
export function invokeAudience(url: string) {
  const u = new URL(url);
  return `${u.protocol}//${u.host.replace(/^[a-z0-9-]+---/, "")}`;
}

const short = (name: string) => name.slice(name.lastIndexOf("/") + 1);
/** Tags must be short and DNS-safe; the revision's random suffix is unique within the service. */
const tagFor = (revisionId: string) => `r-${revisionId.slice(revisionId.lastIndexOf("-") + 1)}`;

function promotions(svc: Service): string[] {
  try {
    const list = JSON.parse(svc.annotations?.[PROMOTIONS] ?? "[]");
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** The service's traffic as explicit per-revision targets (never "latest", which would follow deploys). */
function pinned(svc: Service): (TrafficTarget & { percent: number })[] {
  return (svc.traffic ?? []).map((t) => {
    if (t.type !== BY_REVISION || !t.revision) throw new Error(`${svc.name} has traffic that isn't pinned to a revision`);
    return { type: BY_REVISION, revision: t.revision, percent: t.percent ?? 0, ...(t.tag ? { tag: t.tag } : {}) };
  });
}
