// Which ECS task this migrate run is, and who started it. ECS doesn't record a caller on the task (its
// startedBy is whatever the caller chose); CloudTrail does, on the RunTask call that started it, along
// with the ARN of the task that call made. So: this task's own ARN, from ECS's task metadata, then the
// one RunTask event whose response names it. An exact match: someone else starting a run at the same
// moment can't be mistaken for whoever started this one.
//
// CloudTrail's event history needs no trail, and keeps 90 days. It usually has an event within five
// minutes, sometimes fifteen, so this waits up to twenty. The task's role needs cloudtrail:LookupEvents,
// which AWS can't narrow to a resource (the Terraform module grants only that).
import type { Env, JobRun } from "@kuriko/adapter-core";
import { ACCOUNT, AwsApiError, awsJsonCall, REGION, type AwsJsonCall } from "./api.ts";
import { credentialSource, type CredentialSource } from "./credentials.ts";

/** ECS puts the task metadata endpoint here, on the task's own link-local address. */
const METADATA = /^http:\/\/169\.254\.170\.2\/v4\/[A-Za-z0-9-]+$/;
const TASK_ARN = /^arn:aws:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[0-9a-f]{32}$/;
/** RunTask is looked for from this long before the task's image began to pull. */
const BEFORE_MS = 15 * 60_000;
/** CloudTrail usually has an event within five minutes. Ask this often, this many times (20 minutes). */
const POLL_MS = 30_000;
const POLLS = 40;

export interface AwsJobRunConfig {
  /**
   * KURIKO_AWS_REGION and KURIKO_AWS_ACCOUNT from the Terraform module, and
   * ECS_CONTAINER_METADATA_URI_V4, which ECS sets in every task.
   */
  env?: Env;
  credentials?: CredentialSource;
  fetch?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
}

interface TrailEvent {
  eventSource?: string;
  eventName?: string;
  errorCode?: string;
  userIdentity?: { type?: string; arn?: string; invokedBy?: string };
  responseElements?: { tasks?: { taskArn?: string }[] } | null;
}

export class AwsJobRun implements JobRun {
  readonly #env: Env;
  readonly #call: AwsJsonCall;
  readonly #fetch: typeof fetch;
  readonly #wait;

  constructor(cfg: AwsJobRunConfig = {}) {
    this.#env = cfg.env ?? process.env;
    this.#fetch = cfg.fetch ?? fetch;
    this.#call = awsJsonCall(cfg.credentials ?? credentialSource(this.#env, cfg.fetch ? { fetch: cfg.fetch } : {}), this.#fetch);
    this.#wait = cfg.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  }

  /**
   * Secrets named by their name alone are in the install's own account and region: this is their ARN
   * up to the name. Secrets Manager takes that partial ARN, and the gateway reads it.
   */
  async secretStore() {
    return `arn:aws:secretsmanager:${this.#region()}:${this.#account()}:secret:`;
  }

  #region() {
    const region = this.#env.KURIKO_AWS_REGION;
    if (!region || !REGION.test(region)) throw new Error("KURIKO_AWS_REGION isn't set to an AWS region.");
    return region;
  }

  #account() {
    const account = this.#env.KURIKO_AWS_ACCOUNT;
    if (!account || !ACCOUNT.test(account)) throw new Error("KURIKO_AWS_ACCOUNT isn't set to an AWS account id.");
    return account;
  }

  /** This task's ARN, and when its image began to pull (a little after it was started). */
  async #task(): Promise<{ arn: string; began: number }> {
    const uri = this.#env.ECS_CONTAINER_METADATA_URI_V4;
    if (!uri || !METADATA.test(uri)) throw new Error("This isn't running as an ECS task.");
    const res = await this.#fetch(`${uri}/task`, { redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`ECS's task metadata answered ${res.status}.`);
    const task = (await res.json()) as { TaskARN?: string; PullStartedAt?: string };
    if (!task.TaskARN || !TASK_ARN.test(task.TaskARN)) throw new Error("ECS's task metadata has no task ARN.");
    const pulled = Date.parse(task.PullStartedAt ?? "");
    return { arn: task.TaskARN, began: Number.isNaN(pulled) ? Date.now() : pulled };
  }

  async startedBy() {
    const region = this.#region();
    this.#account();
    const task = await this.#task();
    const from = Math.floor((task.began - BEFORE_MS) / 1000);

    for (let poll = 1; ; poll++) {
      for (let next: string | undefined, first = true; first || next; first = false) {
        const page = await this.#retrying(() =>
          this.#call<{ Events?: { CloudTrailEvent?: string }[]; NextToken?: string }>("cloudtrail", region, "LookupEvents", {
            LookupAttributes: [{ AttributeKey: "EventName", AttributeValue: "RunTask" }],
            StartTime: from,
            MaxResults: 50,
            ...(next ? { NextToken: next } : {}),
          }),
        );
        for (const raw of page.Events ?? []) {
          const e = parse(raw.CloudTrailEvent);
          if (!e || e.eventSource !== "ecs.amazonaws.com" || e.eventName !== "RunTask" || e.errorCode) continue;
          if (!(e.responseElements?.tasks ?? []).some((t) => t.taskArn === task.arn)) continue;
          const who = e.userIdentity?.arn ?? (e.userIdentity?.invokedBy ? `${e.userIdentity.invokedBy} (an AWS service)` : undefined);
          if (!who) throw new Error("CloudTrail recorded the call that started this run, but not who made it.");
          return who;
        }
        next = page.NextToken;
      }
      if (poll === POLLS) throw new Error("CloudTrail has no record of who started this run.");
      await this.#wait(POLL_MS);
    }
  }

  /** CloudTrail allows two lookups a second; a new grant can take a little to be honoured. */
  async #retrying<T>(f: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await f();
      } catch (e) {
        const again = e instanceof AwsApiError && (e.type === "ThrottlingException" || e.status === 429 || (e.status === 400 && e.type === "AccessDeniedException"));
        if (!again || attempt === 4) throw e;
        await this.#wait(e.type === "AccessDeniedException" ? 15_000 : 1_000);
      }
    }
  }
}

function parse(raw: string | undefined): TrailEvent | null {
  try {
    const e = JSON.parse(raw ?? "") as unknown;
    return e && typeof e === "object" ? (e as TrailEvent) : null;
  } catch {
    return null;
  }
}
