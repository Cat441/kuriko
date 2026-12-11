// Which Cloud Run job execution this is, and who started it. Google records the caller's identity on
// every execution (a person's or service account's email, or a federated identity's subject and pool),
// so an audit entry needn't take anyone's word for it. The job's own account needs run.executions.get on
// its own job (the Terraform module grants it).
import type { JobRun } from "@kuriko/adapter-core";
import { createApi, GcpApiError, type Call } from "./api.ts";

export interface GcpJobRunConfig {
  /** CLOUD_RUN_JOB and CLOUD_RUN_EXECUTION, which Cloud Run sets in every job. */
  env?: Record<string, string | undefined>;
  /** For tests: the metadata server and Google's APIs. */
  metadata?: (path: string) => Promise<string>;
  call?: Call;
  wait?: (ms: number) => Promise<void>;
}

async function fromMetadataServer(path: string) {
  const res = await fetch(`http://metadata.google.internal/computeMetadata/v1/${path}`, { headers: { "Metadata-Flavor": "Google" } });
  if (!res.ok) throw new Error(`Google's metadata server answered ${res.status} for ${path}`);
  return (await res.text()).trim();
}

export class GcpJobRun implements JobRun {
  readonly #env;
  readonly #metadata;
  readonly #call;
  readonly #wait;

  constructor(cfg: GcpJobRunConfig = {}) {
    this.#env = cfg.env ?? process.env;
    this.#metadata = cfg.metadata ?? fromMetadataServer;
    this.#call = cfg.call ?? createApi();
    this.#wait = cfg.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  }

  /** Secrets named by their name alone are in the install's own project. */
  secretStore() {
    return this.#project();
  }

  #project() {
    return this.#metadata("project/project-id");
  }

  async startedBy() {
    const { CLOUD_RUN_JOB: job, CLOUD_RUN_EXECUTION: execution } = this.#env;
    if (!job || !execution) throw new Error("This isn't running as a Cloud Run job.");
    const project = await this.#project();
    const region = (await this.#metadata("instance/region")).split("/").pop();
    const url = `https://run.googleapis.com/v2/projects/${project}/locations/${region}/jobs/${job}/executions/${execution}`;
    // The grant is new right after an install or upgrade, and Google can take a little to honour it.
    for (let attempt = 1; ; attempt++) {
      try {
        const { creator } = await this.#call<{ creator?: string }>("GET", url);
        if (!creator) throw new Error("Google recorded nobody as having started this run.");
        return creator;
      } catch (e) {
        if (!(e instanceof GcpApiError && e.status === 403) || attempt === 4) throw e;
        await this.#wait(5000);
      }
    }
  }
}
