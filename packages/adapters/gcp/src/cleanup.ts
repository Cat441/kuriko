// What `kuriko tools cleanup` needs from GCP to remove a deleted tool: its Cloud Run service (with
// every revision), its images and its sources. It runs on the machine of whoever runs Kuriko, with
// their own Google sign-in, because the gateway's identity has no right that deletes (Terraform's
// kurikoToolRunner). The same adapter code as the gateway's, so the adapter contract covers it.
import type { Builder, Runtime } from "@kuriko/adapter-core";
import { createApi, type AuthedFetch } from "./api.ts";
import { GcpBuilder } from "./builder.ts";
import { GcpRuntime } from "./runtime.ts";

export interface GcpCleanupConfig {
  project: string;
  region: string;
  /** Terraform's <project>-kuriko-sources. */
  sourcesBucket: string;
  /** e.g. europe-west2-docker.pkg.dev/<project>/kuriko-tools. */
  toolsRepository: string;
  /** fetch with the person's own access token (the CLI uses gcloud's). */
  fetch: AuthedFetch;
}

export interface ToolCleanup {
  runtime: Pick<Runtime, "destroy" | "status">;
  builder: Pick<Builder, "forget" | "images">;
}

export function createGcpCleanup(cfg: GcpCleanupConfig): ToolCleanup {
  const call = createApi(cfg.fetch);
  // Deploying needs these; removing doesn't.
  const runtime = new GcpRuntime(call, { project: cfg.project, region: cfg.region, toolServiceAccount: "", toolSubnetwork: "", placeholderImage: "" });
  const builder = new GcpBuilder(call, cfg.fetch, { project: cfg.project, region: cfg.region, sourcesBucket: cfg.sourcesBucket, logsBucket: "", builderServiceAccount: "", toolsRepository: cfg.toolsRepository });
  return { runtime, builder };
}
