// Deploy events from EventBridge (infra/terraform/aws, #268): S3's "Object Created" for uploads landing in
// the tools' bucket under sources/, and CodeBuild's "Build State Change" for Kuriko's project, sent to the
// gateway's /hooks/aws by an API destination. The destination's connection adds a key only it and the
// gateway hold (Authorization: Bearer <key>, from Secrets Manager).
//
// An event never says what happened, only which deploy to look at again: the gateway then reads the
// upload or build from S3 and CodeBuild itself. So the key keeps strangers from making the gateway
// look early; it can't make a deploy move on that shouldn't.
import { createHash, timingSafeEqual } from "node:crypto";
import { EventRefusedError, type DeployEvent, type DeployEvents } from "@kuriko/adapter-core";
import { ACCOUNT, REGION } from "./api.ts";

export interface AwsEventsConfig {
  region: string;
  /** The install's own account id: events from any other account are ignored. */
  account: string;
  /** The tools' bucket (AwsBuilder's): only its sources/ are uploads. */
  bucket: string;
  /** Kuriko's CodeBuild project (AwsBuilder's): only its builds are Kuriko's. */
  project: string;
  /** The key the API destination sends (from Secrets Manager); read on each call, so a rotation takes effect. */
  key: () => Promise<string>;
}

const SOURCE = /^sources\/[a-z](?:[a-z0-9-]*[a-z0-9])?\/[0-9a-f]{16}\.tgz$/;
const BUILD_UUID = /^[0-9a-f-]{36}$/;
/** Builds that have finished, one way or another: the ones a deploy waits for. */
const FINISHED = new Set(["SUCCEEDED", "FAILED", "FAULT", "STOPPED", "TIMED_OUT"]);

interface AwsEvent {
  source?: string;
  "detail-type"?: string;
  account?: string;
  region?: string;
  detail?: {
    bucket?: { name?: string };
    object?: { key?: string };
    "project-name"?: string;
    "build-id"?: string;
    "build-status"?: string;
  };
}

const digest = (s: string) => createHash("sha256").update(s).digest();

export class AwsDeployEvents implements DeployEvents {
  readonly #cfg: AwsEventsConfig;

  constructor(cfg: AwsEventsConfig) {
    if (!REGION.test(cfg.region)) throw new Error(`Not an AWS region: "${cfg.region}"`);
    if (!ACCOUNT.test(cfg.account)) throw new Error(`Not an AWS account id: "${cfg.account}"`);
    if (!cfg.bucket || !cfg.project) throw new Error("The tools' bucket and build project are required");
    this.#cfg = cfg;
  }

  async read(call: Parameters<DeployEvents["read"]>[0]): Promise<DeployEvent | null> {
    const given = /^Bearer (\S+)$/i.exec(call.authorization ?? "")?.[1];
    if (!given) throw new EventRefusedError("no key");
    const key = await this.#cfg.key();
    // A key too short to guess, or the check means nothing: refuse everything rather than accept a weak one.
    if (key.length < 32) throw new Error("The events key is missing or too short (at least 32 characters)");
    // Compared as digests, so neither the length nor the content leaks through timing.
    if (!timingSafeEqual(digest(given), digest(key))) throw new EventRefusedError("wrong key");
    if (call.path !== "/hooks/aws") return null;

    const e = (await call.body()) as AwsEvent | null;
    if (!e || typeof e !== "object" || e.account !== this.#cfg.account || e.region !== this.#cfg.region) return null;
    const d = e.detail ?? {};
    if (e.source === "aws.s3" && e["detail-type"] === "Object Created" && d.bucket?.name === this.#cfg.bucket && SOURCE.test(d.object?.key ?? "")) {
      return { source: d.object!.key! };
    }
    if (e.source === "aws.codebuild" && e["detail-type"] === "CodeBuild Build State Change" && d["project-name"] === this.#cfg.project && FINISHED.has(d["build-status"] ?? "")) {
      // build-id is the build's ARN: arn:aws:codebuild:<region>:<account>:build/<project>:<uuid>. The builder's ids are <project>:<uuid>.
      const prefix = `arn:aws:codebuild:${this.#cfg.region}:${this.#cfg.account}:build/${this.#cfg.project}:`;
      const arn = d["build-id"] ?? "";
      if (arn.startsWith(prefix) && BUILD_UUID.test(arn.slice(prefix.length))) return { build: `${this.#cfg.project}:${arn.slice(prefix.length)}` };
    }
    return null;
  }
}
