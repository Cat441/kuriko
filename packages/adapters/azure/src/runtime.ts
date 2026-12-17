import { createHash, randomBytes } from "node:crypto";
import { NotFoundError, PREVIEWS_KEPT, type DeployInput, type InvokeCall, type Revision, type Runtime, type ToolStatus } from "@kuriko/adapter-core";
import type { ArmApi } from "./arm.ts";
import type { InvokeSigner } from "./invoke.ts";

export interface AzureRuntimeConfig {
  /** Where tools' apps are made: the tools' own Container Apps environment (internal: no public address). */
  location: string;
  environment: string;
  /** The gateway's subnet (CIDR): the only addresses a tool's app accepts requests from. */
  gatewaySubnet: string;
  /** The registry that holds tools' images, and a pull-only credential for it (from Key Vault, never given to a tool). */
  registry: string;
  pullCredential: () => Promise<{ username: string; password: string }>;
  /** Kuriko's doorman image, in that registry: every tool's front door, and the placeholder before a publish. */
  doormanImage: string;
  /** How long to wait for a Container Apps change to finish. */
  timeoutMs?: number;
  /** Newest revisions that keep a preview label, besides the live one (default PREVIEWS_KEPT). */
  previewsKept?: number;
}

type Traffic = { revisionName?: string; latestRevision?: boolean; weight?: number; label?: string };
interface ContainerApp {
  id?: string;
  name?: string;
  location?: string;
  tags?: Record<string, string>;
  properties?: {
    environmentId?: string;
    configuration?: {
      activeRevisionsMode?: string;
      ingress?: { fqdn?: string; external?: boolean; targetPort?: number; transport?: string; allowInsecure?: boolean; traffic?: Traffic[]; ipSecurityRestrictions?: { name: string; ipAddressRange: string; action: string }[] };
      registries?: { server: string; username: string; passwordSecretRef: string }[];
      secrets?: { name: string; value?: string }[];
    };
    template?: Template;
  };
}
interface Template {
  revisionSuffix?: string;
  containers: { name: string; image: string; env?: { name: string; value: string }[]; resources: { cpu: number; memory: string } }[];
  scale?: { minReplicas?: number; maxReplicas?: number };
}
interface AppRevision {
  name: string;
  properties?: { createdTime?: string; active?: boolean; template?: Template };
}

/** Revisions that have been live, oldest first (their suffixes, comma-separated); the last is live now. A tag on the app itself. */
const PROMOTIONS = "kuriko-promotions";
/** Azure tag values hold 256 characters: 25 suffixes of 8 hex and their commas. Rollback only needs the last two. */
const MAX_HISTORY = 25;
/** Kuriko's own rule for tool ids (the gateway's register_tool): lowercase slugs of up to 40 characters. */
const TOOL_ID = /^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$/;
/** Azure's rule for Container App names: up to 32 characters, no "--" (it marks a revision; "---" a label). */
const APP_NAME = /^(?!.*--)[a-z]([a-z0-9-]{0,30}[a-z0-9])?$/;
const SUFFIX = /^[0-9a-f]{8}$/;
const PLACEHOLDER = "placeholder";
/** The doorman listens where ingress sends requests; the tool listens behind it, on localhost. */
const DOOR_PORT = 8080;
const TOOL_PORT = 8081;

/**
 * Container App name for a tool: tool-<id> when that's a valid name, which it is for ids of up to 27
 * characters without "--". Longer ids, or ids with "--", get the start of the id and a hash of all of
 * it (tool-<start>-<8 hex>), so every Kuriko tool can run on Azure. The app's kuriko-tool tag holds
 * the id itself, and is checked, so two ids can never share an app.
 */
export function appName(toolId: string) {
  if (!TOOL_ID.test(toolId)) throw new Error(`Tool id must be a lowercase slug of at most 40 characters: ${toolId}`);
  const plain = `tool-${toolId}`;
  if (APP_NAME.test(plain)) return plain;
  const start = toolId.replace(/-+/g, "-").slice(0, 17).replace(/-$/, "");
  return `tool-${start}-${createHash("sha256").update(toolId).digest("hex").slice(0, 8)}`;
}

/**
 * Each tool is one Container App in the tools' environment, in multiple-revision mode. Every deploy is
 * a new revision with 0% traffic and its own label (the label's address is the preview). Promote pins
 * 100% of traffic to one revision; rollback pins it back to the one live before. Until the first
 * promote, a placeholder revision holds the traffic, so nothing a builder deploys is reachable at the
 * tool's address until it is published. (As GcpRuntime, which this follows.)
 *
 * Only Kuriko reaches a tool: the environment is internal, each app accepts only the gateway's subnet,
 * and every request passes the doorman first, which wants a token the gateway signed for this tool. The
 * doorman is what stops another tool in the same environment calling this one by name, which the
 * subnet rule doesn't. Tools run with no identity at all.
 */
export class AzureRuntime implements Runtime {
  readonly #arm: ArmApi;
  readonly #cfg: AzureRuntimeConfig;
  readonly #signer: InvokeSigner;
  #domain: Promise<string> | null = null;

  constructor(arm: ArmApi, signer: InvokeSigner, cfg: AzureRuntimeConfig) {
    if (!/^[0-9.]+\/[0-9]{1,2}$/.test(cfg.gatewaySubnet)) throw new Error(`Not a subnet: "${cfg.gatewaySubnet}"`);
    if (!/^[a-z0-9]{5,50}\.azurecr\.io$/.test(cfg.registry)) throw new Error(`Not a registry address: "${cfg.registry}"`);
    if (!cfg.doormanImage.startsWith(`${cfg.registry}/`)) throw new Error(`The doorman image must be in the tools' registry (${cfg.registry}), so tools' apps can pull it with no way out`);
    this.#arm = arm;
    this.#signer = signer;
    this.#cfg = cfg;
  }

  #path(toolId: string) {
    return `/containerApps/${appName(toolId)}`;
  }

  async #get(toolId: string): Promise<{ app: ContainerApp; etag: string | null } | null> {
    try {
      const r = await this.#arm.call<ContainerApp>("GET", this.#path(toolId));
      // A shortened name could, in theory, be another tool's: never act on an app that isn't this tool's.
      if (r.body.tags?.["kuriko-tool"] !== toolId) throw new Error(`${appName(toolId)} belongs to another tool (${r.body.tags?.["kuriko-tool"]}), not ${toolId}`);
      return { app: r.body, etag: r.etag };
    } catch (e) {
      if (e instanceof NotFoundError) return null;
      throw e;
    }
  }

  /** The tools' environment's own domain: every tool's address is under it. */
  #environmentDomain() {
    this.#domain ??= this.#arm.call<{ properties?: { defaultDomain?: string } }>("GET", `/managedEnvironments/${this.#cfg.environment}`).then((r) => {
      const d = r.body.properties?.defaultDomain;
      if (!d || !/^[a-z0-9-]+\.[a-z0-9]+\.azurecontainerapps\.io$/.test(d)) throw new Error(`The tools' environment has no usable domain: ${d}`);
      return d;
    });
    this.#domain.catch(() => (this.#domain = null));
    return this.#domain;
  }

  /** The doorman for `toolId`, and the tool behind it (none for the placeholder). */
  async #template(toolId: string, suffix: string, image?: string, env: Record<string, string> = {}): Promise<Template> {
    const door = {
      name: "doorman",
      image: this.#cfg.doormanImage,
      env: [
        { name: "PORT", value: String(DOOR_PORT) },
        // Tokens name the app (what the gateway sees in the tool's address), not the tool id.
        { name: "KURIKO_DOORMAN_TOOL", value: appName(toolId) },
        { name: "KURIKO_DOORMAN_KEYS", value: JSON.stringify(await this.#signer.publicKeys()) },
        ...(image ? [{ name: "KURIKO_DOORMAN_UPSTREAM_PORT", value: String(TOOL_PORT) }] : []),
      ],
      resources: { cpu: 0.25, memory: "0.5Gi" },
    };
    const tool = image
      ? [{ name: "tool", image, env: [...Object.entries(env).map(([name, value]) => ({ name, value })), { name: "PORT", value: String(TOOL_PORT) }], resources: { cpu: 0.75, memory: "1.5Gi" } }]
      : [];
    return { revisionSuffix: suffix, containers: [door, ...tool], scale: { minReplicas: 0, maxReplicas: 5 } };
  }

  async #configuration(traffic: Traffic[]) {
    const pull = await this.#cfg.pullCredential();
    return {
      activeRevisionsMode: "Multiple",
      ingress: {
        // "External" to an internal environment: reachable inside Kuriko's network only, not the internet.
        external: true,
        targetPort: DOOR_PORT,
        transport: "http",
        allowInsecure: false,
        traffic,
        ipSecurityRestrictions: [{ name: "kuriko-gateway", ipAddressRange: this.#cfg.gatewaySubnet, action: "Allow" }],
      },
      // A pull-only password, as an app secret that's never given to a container: no identity, so a
      // tool has nothing to sign in with.
      registries: [{ server: this.#cfg.registry, username: pull.username, passwordSecretRef: "registry-pull" }],
      secrets: [{ name: "registry-pull", value: pull.password }],
    };
  }

  /** Writes the app, failing rather than overwriting if someone else changed it since `etag`. */
  async #update(toolId: string, app: ContainerApp, etag: string | null) {
    await this.#arm.call("PUT", this.#path(toolId), app, etag ? { "if-match": etag } : {});
  }

  async #create(toolId: string) {
    const env = `${this.#arm.base}/managedEnvironments/${this.#cfg.environment}`;
    await this.#arm.call("PUT", this.#path(toolId), {
      location: this.#cfg.location,
      tags: { "managed-by": "kuriko", "kuriko-tool": toolId, [PROMOTIONS]: "" },
      properties: {
        environmentId: env,
        configuration: await this.#configuration([{ revisionName: `${appName(toolId)}--${PLACEHOLDER}`, weight: 100 }]),
        template: await this.#template(toolId, PLACEHOLDER),
      },
    } satisfies ContainerApp);
    return (await this.#get(toolId))!;
  }

  async #revisions(toolId: string): Promise<AppRevision[]> {
    const out: AppRevision[] = [];
    let path: string | null = `${this.#path(toolId)}/revisions`;
    while (path) {
      const page: { value?: AppRevision[]; nextLink?: string } = (await this.#arm.call<{ value?: AppRevision[]; nextLink?: string }>("GET", path)).body;
      out.push(...(page.value ?? []));
      // nextLink is a full Resource Manager URL; only its path under this app is followed.
      const next = page.nextLink ? new URL(page.nextLink) : null;
      path = next && next.pathname.startsWith(`${this.#arm.base}${this.#path(toolId)}/revisions`) ? `${next.pathname.slice(this.#arm.base.length)}?${new URLSearchParams([...next.searchParams].filter(([k]) => k !== "api-version"))}` : null;
    }
    return out.filter((r) => suffixOf(r.name) !== PLACEHOLDER);
  }

  async #status(toolId: string, app: ContainerApp): Promise<ToolStatus> {
    const fqdn = app.properties?.configuration?.ingress?.fqdn ?? "";
    const labels = new Map((app.properties?.configuration?.ingress?.traffic ?? []).filter((t) => t.label && t.revisionName).map((t) => [t.revisionName!, t.label!]));
    const revisions: Revision[] = (await this.#revisions(toolId))
      .map((r) => {
        const label = labels.get(r.name);
        const image = r.properties?.template?.containers.find((c) => c.name === "tool")?.image ?? "";
        return { id: r.name, image, createdAt: new Date(r.properties?.createdTime ?? 0), previewUrl: label && fqdn ? `https://${labelHost(fqdn, label)}` : "" };
      })
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const live = promotions(app).at(-1);
    return { toolId, live: revisions.find((r) => suffixOf(r.id) === live) ?? null, revisions, url: fqdn ? `https://${fqdn}` : "" };
  }

  async deploy({ toolId, image, env }: DeployInput): Promise<Revision> {
    const got = (await this.#get(toolId)) ?? (await this.#create(toolId));
    const suffix = randomBytes(4).toString("hex");
    const id = `${appName(toolId)}--${suffix}`;
    // Live traffic stays exactly as it is; the new revision only gets a label, and the oldest previews
    // lose theirs (see PREVIEWS_KEPT).
    const traffic = pinned(got.app);
    traffic.push({ revisionName: id, weight: 0, label: labelFor(id) });
    const created = await this.#created(toolId);
    created.set(id, Number.MAX_SAFE_INTEGER); // newest, whatever the clocks say
    await this.#update(toolId, await this.#app(got.app, { template: await this.#template(toolId, suffix, image, env), traffic: this.#retire(traffic, created) }), got.etag);
    const rev = (await this.#status(toolId, (await this.#get(toolId))!.app)).revisions.find((r) => r.id === id);
    if (!rev) throw new Error(`Revision ${id} was not created`);
    return rev;
  }

  async promote(toolId: string, revisionId: string) {
    const got = await this.#get(toolId);
    if (!got) throw new NotFoundError(`No tool "${toolId}"`);
    const rev = (await this.#revisions(toolId)).find((r) => r.name === revisionId);
    if (!rev) throw new NotFoundError(`No revision "${revisionId}"`);
    const history = [...promotions(got.app), suffixOf(revisionId)].slice(-MAX_HISTORY);
    await this.#route(toolId, got, rev, history);
    return this.#status(toolId, (await this.#get(toolId))!.app);
  }

  async rollback(toolId: string) {
    const got = await this.#get(toolId);
    if (!got) throw new NotFoundError(`No tool "${toolId}"`);
    const history = promotions(got.app);
    const previous = history.at(-2);
    if (!previous) throw new Error(`Tool "${toolId}" has no earlier live revision to roll back to`);
    const rev = (await this.#revisions(toolId)).find((r) => suffixOf(r.name) === previous);
    if (!rev) throw new Error(`Tool "${toolId}"'s earlier live revision is gone`);
    await this.#route(toolId, got, rev, history.slice(0, -1));
    return this.#status(toolId, (await this.#get(toolId))!.app);
  }

  /** All traffic to `rev`; the newest other revisions keep their labels (preview addresses) at 0%. */
  async #route(toolId: string, got: { app: ContainerApp; etag: string | null }, rev: AppRevision, history: string[]) {
    // Azure only routes to an active revision; one whose preview was retired may have been deactivated.
    if (rev.properties?.active === false) await this.#arm.call("POST", `${this.#path(toolId)}/revisions/${rev.name}/activate`);
    const traffic = pinned(got.app).map((t) => ({ ...t, weight: t.revisionName === rev.name ? 100 : 0 }));
    if (!traffic.some((t) => t.revisionName === rev.name)) traffic.push({ revisionName: rev.name, weight: 100, label: labelFor(rev.name) });
    // The placeholder only holds traffic until something is published.
    const kept = this.#retire(traffic, await this.#created(toolId));
    await this.#update(toolId, await this.#app({ ...got.app, tags: { ...got.app.tags, [PROMOTIONS]: history.join(",") } }, { traffic: kept }), got.etag);
  }

  /** The app as read, with new traffic (and a new template, for a deploy), and secrets filled in again (reads leave them out). */
  async #app(app: ContainerApp, change: { template?: Template; traffic: Traffic[] }): Promise<ContainerApp> {
    const { id: _id, name: _name, ...rest } = app;
    return {
      ...rest,
      properties: {
        ...(app.properties?.environmentId ? { environmentId: app.properties.environmentId } : {}),
        configuration: await this.#configuration(change.traffic),
        // A template without a new suffix would make a revision anyway; a traffic change keeps the current one.
        template: change.template ?? app.properties!.template!,
      },
    };
  }

  /** When each of a tool's revisions was made, for telling the newest previews from the oldest. */
  async #created(toolId: string) {
    return new Map((await this.#revisions(toolId)).map((r) => [r.name, new Date(r.properties?.createdTime ?? 0).getTime()]));
  }

  /**
   * Traffic with only the newest previews still labelled. Whatever takes traffic is kept as it is; a
   * 0% revision keeps its entry only while it keeps its label (a revision needn't be in the traffic
   * list to be promoted later).
   */
  #retire(traffic: (Traffic & { weight: number })[], created: Map<string, number>) {
    const keep = this.#cfg.previewsKept ?? PREVIEWS_KEPT;
    const newest = traffic
      .filter((t) => t.weight === 0 && t.label && t.revisionName)
      .sort((a, b) => (created.get(b.revisionName!) ?? 0) - (created.get(a.revisionName!) ?? 0))
      .slice(0, keep)
      .map((t) => t.revisionName);
    return traffic.filter((t) => t.weight > 0 || (t.label && newest.includes(t.revisionName)));
  }

  async status(toolId: string) {
    const got = await this.#get(toolId);
    return got ? this.#status(toolId, got.app) : null;
  }

  /**
   * The doorman's token for the tool at `url` (its own address or a preview's): only addresses in
   * the tools' environment, of a tool's app, get one.
   */
  async invokeHeaders({ url }: InvokeCall) {
    const domain = await this.#environmentDomain();
    const u = new URL(url);
    const host = u.hostname;
    const first = host.endsWith(`.${domain}`) ? host.slice(0, -domain.length - 1) : "";
    // <app> for the live address, <app>---r-<8 hex> for a preview. App names have no "--", so this splits one way only.
    const [app = "", label, ...more] = first.split("---");
    if (u.protocol !== "https:" || more.length || (label !== undefined && !/^r-[0-9a-f]{8}$/.test(label)) || !APP_NAME.test(app) || !app.startsWith("tool-"))
      throw new Error(`Not a tool's address in the tools' environment: ${url}`);
    return { "x-kuriko-invoke": await this.#signer.token(app) };
  }

  async destroy(toolId: string) {
    try {
      await this.#arm.call("DELETE", this.#path(toolId));
    } catch (e) {
      if (!(e instanceof NotFoundError)) throw e;
    }
  }
}

/** A revision's suffix: tool-crm--1a2b3c4d is 1a2b3c4d. */
const suffixOf = (name: string) => name.slice(name.lastIndexOf("--") + 2);
/** Labels must be short and DNS-safe; the revision's random suffix is unique within the app. */
const labelFor = (revisionName: string) => `r-${suffixOf(revisionName)}`;
/** A label's address: the app's, with ---<label> after its first part (tool-crm---r-1a2b3c4d.<domain>). */
const labelHost = (fqdn: string, label: string) => fqdn.replace(/^([^.]+)\./, `$1---${label}.`);

function promotions(app: ContainerApp): string[] {
  return (app.tags?.[PROMOTIONS] ?? "").split(",").filter((s) => SUFFIX.test(s));
}

/** The app's traffic as explicit per-revision targets (never "latest", which would follow deploys). */
function pinned(app: ContainerApp): (Traffic & { weight: number })[] {
  return (app.properties?.configuration?.ingress?.traffic ?? []).map((t) => {
    if (t.latestRevision || !t.revisionName) throw new Error(`${app.name} has traffic that isn't pinned to a revision`);
    return { revisionName: t.revisionName, weight: t.weight ?? 0, ...(t.label ? { label: t.label } : {}) };
  });
}
