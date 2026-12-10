// Which Container Apps job execution this is, and who started it. Azure doesn't record a caller on the
// execution itself, as Google does; its Activity Log does, on the job's start action. So: when this
// execution started, then whoever the Activity Log says started this job just before. If more than
// one person started it then, it can't tell which, and says so rather than guess.
//
// The job's identity needs Microsoft.App/jobs/executions/read on the job, and
// Microsoft.Insights/eventtypes/values/read on the subscription: Azure answers a reader granted any
// narrower with no events at all (the Terraform module grants both).
import type { Env, JobRun } from "@kuriko/adapter-core";
import { ARM } from "./arm.ts";
import { authedFetch, AzureApiError, jsonCall, type JsonCall } from "./http.ts";
import { tokenSource, type TokenSource } from "./token.ts";

const JOB_ID = /^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[A-Za-z0-9._()-]+\/providers\/Microsoft\.App\/jobs\/[a-z0-9-]+$/i;
const START = "microsoft.app/jobs/start/action";
const JOBS_API = "2025-01-01";
const ACTIVITY_LOG_API = "2015-04-01";
/** A start this long before the execution began counts as having started it. */
const BEFORE_MS = 10 * 60_000;
/** The Activity Log usually has an event within a few minutes. Ask this often, this many times. */
const POLL_MS = 30_000;
const POLLS = 20;

export interface AzureJobRunConfig {
  /**
   * KURIKO_AZURE_JOB (this job's resource id) and KURIKO_AZURE_KEY_VAULT from the Terraform module;
   * CONTAINER_APP_JOB_EXECUTION_NAME, which Container Apps sets in every execution.
   */
  env?: Env;
  token?: TokenSource;
  fetch?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
}

interface ActivityEvent {
  caller?: string;
  eventTimestamp?: string;
  operationName?: { value?: string };
  status?: { value?: string };
}

export class AzureJobRun implements JobRun {
  readonly #env: Env;
  readonly #jobs: JsonCall;
  readonly #log: JsonCall;
  readonly #wait;

  constructor(cfg: AzureJobRunConfig = {}) {
    this.#env = cfg.env ?? process.env;
    const send = authedFetch({
      token: cfg.token ?? tokenSource(this.#env, cfg.fetch ? { fetch: cfg.fetch } : {}),
      resource: ARM,
      // Only this job, and the subscription's Activity Log.
      allowed: (u) => {
        const job = this.#job();
        const p = u.pathname.toLowerCase();
        return u.origin === ARM && (p.startsWith(`${job.toLowerCase()}/executions/`) || p === `${job.split("/").slice(0, 3).join("/").toLowerCase()}/providers/microsoft.insights/eventtypes/management/values`);
      },
      refusal: (u) => `The migrate job only reads its own executions and the Activity Log, not ${u.origin}${u.pathname}.`,
      ...(cfg.fetch ? { fetch: cfg.fetch } : {}),
    });
    this.#jobs = jsonCall(send, JOBS_API);
    this.#log = jsonCall(send, ACTIVITY_LOG_API);
    this.#wait = cfg.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  }

  /** Secrets named by their name alone are in Kuriko's own vault. */
  async secretStore() {
    const vault = this.#env.KURIKO_AZURE_KEY_VAULT;
    if (!vault || !/^https:\/\/[a-z0-9-]+\.vault\.azure\.net\/?$/i.test(vault)) throw new Error("KURIKO_AZURE_KEY_VAULT isn't set to a Key Vault's address.");
    return vault.replace(/\/$/, "");
  }

  #job() {
    const job = this.#env.KURIKO_AZURE_JOB;
    if (!job || !JOB_ID.test(job)) throw new Error("KURIKO_AZURE_JOB isn't set to this job's resource id.");
    return job;
  }

  async startedBy() {
    const execution = this.#env.CONTAINER_APP_JOB_EXECUTION_NAME;
    if (!execution) throw new Error("This isn't running as a Container Apps job.");
    const job = this.#job();
    if (!/^[a-z0-9-]+$/i.test(execution)) throw new Error(`Not an execution name: ${execution}`);

    const run = await this.#retrying(() => this.#jobs<{ properties?: { startTime?: string } }>("GET", `${ARM}${job}/executions/${execution}`));
    const began = Date.parse(run.properties?.startTime ?? "");
    if (Number.isNaN(began)) throw new Error(`Azure gave no start time for ${execution}.`);

    const url = new URL(`${ARM}${job.split("/").slice(0, 3).join("/")}/providers/Microsoft.Insights/eventtypes/management/values`);
    const from = new Date(began - BEFORE_MS).toISOString();
    // A start's events land at or a little after the moment it's asked for, never after the run began.
    url.searchParams.set("$filter", `eventTimestamp ge '${from}' and eventTimestamp le '${new Date(began + 60_000).toISOString()}' and resourceUri eq '${job}'`);
    url.searchParams.set("$select", "caller,eventTimestamp,operationName,status");

    for (let poll = 1; ; poll++) {
      const callers = new Set<string>();
      for (let next: string | undefined = url.toString(); next; ) {
        const page = await this.#retrying(() => this.#log<{ value?: ActivityEvent[]; nextLink?: string }>("GET", next!));
        for (const e of page.value ?? []) if (e.operationName?.value?.toLowerCase() === START && e.caller) callers.add(e.caller.toLowerCase());
        next = page.nextLink;
      }
      if (callers.size === 1) return [...callers][0]!;
      if (callers.size > 1)
        throw new Error(`More than one caller started this job within ${BEFORE_MS / 60_000} minutes of this run (${[...callers].join(", ")}), so the Activity Log can't say which started this one.`);
      if (poll === POLLS) throw new Error("The Activity Log has no record of who started this run.");
      await this.#wait(POLL_MS);
    }
  }

  /** A grant is new right after an install or upgrade, and Azure can take a little to honour it. */
  async #retrying<T>(f: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await f();
      } catch (e) {
        if (!(e instanceof AzureApiError && e.status === 403) || attempt === 4) throw e;
        await this.#wait(15_000);
      }
    }
  }
}
