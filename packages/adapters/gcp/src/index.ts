import type { CloudAdapter } from "@kuriko/adapter-core";
import { createApi, createAuthedFetch, type AuthedFetch, type Call } from "./api.ts";
import { GcpAddresses } from "./addresses.ts";
import { GcpBuilder, type GcpBuilderConfig } from "./builder.ts";
import { GcpKeys } from "./keys.ts";
import { GcpRuntime } from "./runtime.ts";
import { GcpSecrets } from "./secrets.ts";

export { invokeAudience, serviceId } from "./runtime.ts";
export { createAuthedFetch } from "./api.ts";

export interface GcpAdapterConfig extends Omit<GcpBuilderConfig, "project" | "region"> {
  project: string;
  region: string;
  /** Cloud KMS key for per-user tokens: projects/<p>/locations/<r>/keyRings/<ring>/cryptoKeys/<key>. */
  kmsKey: string;
  /** Service account tools run as. Give it no roles. */
  toolServiceAccount: string;
  /** The subnet tools' traffic leaves through, in a network with no way out (Terraform's kuriko-tools). */
  toolSubnetwork: string;
  /** Shown at a tool's URL before its first publish. */
  placeholderImage?: string;
  /** Newest revisions per tool that keep a preview, besides the live one (default PREVIEWS_KEPT). */
  previewsKept?: number;
  /** Tags on the gateway's own service, one per tool's address (Terraform's tool_address_tags). */
  toolAddressTags?: readonly string[];
  /** For tests: a different way to call Google's APIs. */
  call?: Call;
  fetch?: AuthedFetch;
}

/** Cloud Run (tools), Cloud Build (their images), Secret Manager (credentials, read-only), Cloud KMS (per-user tokens). */
export function createGcpAdapter(cfg: GcpAdapterConfig): CloudAdapter {
  const authed = cfg.fetch ?? createAuthedFetch();
  const call = cfg.call ?? createApi(authed);
  // No tool may run with a way out to the internet: refuse to start without the subnet that has none.
  if (!/^projects\/[^/]+\/regions\/[^/]+\/subnetworks\/[^/]+$/.test(cfg.toolSubnetwork ?? ""))
    throw new Error(`The tools' subnet must be projects/<p>/regions/<r>/subnetworks/<name>, not "${cfg.toolSubnetwork ?? ""}"`);
  return {
    name: "gcp",
    runtime: new GcpRuntime(call, {
      project: cfg.project,
      region: cfg.region,
      toolServiceAccount: cfg.toolServiceAccount,
      toolSubnetwork: cfg.toolSubnetwork,
      placeholderImage: cfg.placeholderImage ?? "us-docker.pkg.dev/cloudrun/container/placeholder",
      ...(cfg.previewsKept !== undefined ? { previewsKept: cfg.previewsKept } : {}),
    }),
    addresses: new GcpAddresses(cfg.toolAddressTags ?? []),
    builder: new GcpBuilder(call, authed, {
      project: cfg.project,
      region: cfg.region,
      sourcesBucket: cfg.sourcesBucket,
      logsBucket: cfg.logsBucket,
      builderServiceAccount: cfg.builderServiceAccount,
      toolsRepository: cfg.toolsRepository,
    }),
    secrets: new GcpSecrets(call, cfg.project),
    keys: new GcpKeys(call, cfg.kmsKey),
  };
}
