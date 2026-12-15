import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { NotFoundError, UPLOAD_HEADERS, type Build, type Builder } from "@kuriko/adapter-core";
import { awsJsonCall, REGION, type AwsJsonCall } from "./api.ts";
import { credentialSource, type CredentialSource } from "./credentials.ts";
import { S3Bucket } from "./s3.ts";

export interface AwsBuilderConfig {
  region: string;
  /**
   * The bucket for tools' sources and built zips (versioned, as Lambda needs). Terraform's lifecycle
   * rule deletes sources/ after 3 days; kept/ and artifacts/ stay until a tool is forgotten.
   */
  bucket: string;
  /** The CodeBuild project builds run in: ARM, privileged (for docker), its role able to read sources/ and write artifacts/. */
  project: string;
  /** For tests: where credentials come from (default: Lambda, ECS, else the AWS CLI), how AWS is reached, and the time. */
  credentials?: CredentialSource;
  fetch?: typeof fetch;
  now?: () => number;
}

/** How long an upload link works. */
const UPLOAD_TTL_S = 30 * 60;
const BUILD_TIMEOUT_MIN = 15;
const LOG_TAIL_LINES = 80;
const MAX_LOG_EVENTS = 1000;
const TOOL = /^[a-z](?:[a-z0-9-]*[a-z0-9])?$/;
const SOURCE = /^sources\/([a-z](?:[a-z0-9-]*[a-z0-9])?)\/([0-9a-f]{16})\.tgz$/;
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9_-]{1,254}$/;
const RUNNING = new Set(["IN_PROGRESS"]);
/** A Node image for Kuriko's own packing step, from ECR Public rather than Docker Hub (no pull limits). */
const PACK_IMAGE = "public.ecr.aws/docker/library/node:24-slim";

const tool = (toolId: string) => {
  if (!TOOL.test(toolId)) throw new NotFoundError(`Not a tool id: ${toolId}`);
  return toolId;
};
const kept = (sourceId: string) => sourceId.replace(/^sources\//, "kept/");

/**
 * The build, as a bash script the build runs with -euo pipefail. Kuriko's own steps (fetching the
 * source, packing, uploading) run in the build with its role's credentials. The tool's own code runs
 * only in `docker build`'s RUN steps and in nothing else; a firewall rule keeps those containers off the
 * link-local addresses where the build's credentials (169.254.170.2) and instance metadata live, which
 * checked against real CodeBuild: without it, a RUN step given the credentials path got them.
 */
export const BUILD_SCRIPT = `work=/tmp/kuriko
mkdir -p "$work/src"
aws s3api get-object --bucket "$KURIKO_BUCKET" --key "$KURIKO_SOURCE" "$work/src.tgz" > /dev/null
tar -xzf "$work/src.tgz" -C "$work/src" --no-same-owner --no-same-permissions
iptables -I DOCKER-USER -d 169.254.0.0/16 -j DROP
echo "Building the tool's image"
docker build --platform linux/arm64 -t kuriko-tool "$work/src"
echo "Packing it for Lambda"
cp /tmp/kuriko-pack.ts "$work/pack.ts"
base=$(docker run --rm --network none -v "$work:/w" ${PACK_IMAGE} node /w/pack.ts base /w/src/Dockerfile)
printf 'FROM %s\\n' "$base" | docker build --platform linux/arm64 -q -t kuriko-base - > /dev/null
docker image inspect kuriko-base > "$work/base.json"
docker save kuriko-tool -o "$work/image.tar"
docker run --rm --network none -v "$work:/w" ${PACK_IMAGE} node /w/pack.ts pack /w/image.tar /w/base.json /w/tool.zip
sha=$(sha256sum "$work/tool.zip" | cut -d' ' -f1)
key="artifacts/$KURIKO_TOOL/$sha.zip"
# Written once: the same files make the same zip, and a zip is never replaced.
if ! aws s3api put-object --bucket "$KURIKO_BUCKET" --key "$key" --body "$work/tool.zip" --if-none-match '*' > /dev/null 2> "$work/put.err"; then
  grep -q PreconditionFailed "$work/put.err" || { cat "$work/put.err" >&2; exit 1; }
fi
echo "s3://$KURIKO_BUCKET/$key@sha256:$sha" > "$work/artifact"
echo "Built $key"
`;

/** A file's text, gzipped and base64ed: CodeBuild takes a buildspec of at most 25,600 characters. */
const packed = (s: string) => gzipSync(Buffer.from(s), { level: 9 }).toString("base64");
/** CodeBuild's limit on a buildspec given with a build. */
export const MAX_BUILDSPEC = 25_600;
const PACK_TS = readFileSync(new URL("./pack.ts", import.meta.url), "utf8");

/** The buildspec each build runs: Kuriko's script and packer, and the artifact as an exported variable. */
export function buildspec() {
  return [
    "version: 0.2",
    "env:",
    "  shell: bash",
    "  exported-variables:",
    "    - KURIKO_ARTIFACT",
    "phases:",
    "  build:",
    "    commands:",
    `      - echo ${packed(BUILD_SCRIPT)} | base64 -d | gunzip > /tmp/kuriko-build.sh`,
    `      - echo ${packed(PACK_TS)} | base64 -d | gunzip > /tmp/kuriko-pack.ts`,
    "      - bash -euo pipefail /tmp/kuriko-build.sh",
    "      - export KURIKO_ARTIFACT=$(cat /tmp/kuriko/artifact)",
    "",
  ].join("\n");
}

interface CodeBuildBuild {
  id?: string;
  buildStatus?: string;
  exportedEnvironmentVariables?: { name?: string; value?: string }[];
  logs?: { groupName?: string; streamName?: string };
}

/**
 * CodeBuild in the install's account. Sources arrive through a presigned link that can create one
 * object, once, so the gateway never handles the bytes. Each build runs `docker build` on the tool's
 * Dockerfile, as every cloud does, then keeps only what the tool's own layers add and zips it for Lambda
 * Web Functions, which run Node from a zip rather than images (see pack.ts). A built zip is named by its
 * SHA-256 and written once, so a ref to it always means the same files.
 */
export class AwsBuilder implements Builder {
  readonly #s3: S3Bucket;
  readonly #call: AwsJsonCall;
  readonly #cfg: AwsBuilderConfig;
  readonly #artifact: RegExp;

  constructor(cfg: AwsBuilderConfig) {
    if (!REGION.test(cfg.region)) throw new Error(`Not an AWS region: "${cfg.region}"`);
    if (!PROJECT.test(cfg.project)) throw new Error(`Not a CodeBuild project name: "${cfg.project}"`);
    const credentials = cfg.credentials ?? credentialSource(process.env);
    this.#s3 = new S3Bucket({ bucket: cfg.bucket, region: cfg.region, credentials, ...(cfg.fetch ? { fetch: cfg.fetch } : {}), ...(cfg.now ? { now: cfg.now } : {}) });
    this.#call = awsJsonCall(credentials, cfg.fetch);
    this.#cfg = cfg;
    this.#artifact = new RegExp(`^s3://${cfg.bucket}/artifacts/([a-z](?:[a-z0-9-]*[a-z0-9])?)/([0-9a-f]{64})\\.zip@sha256:([0-9a-f]{64})$`);
  }

  async createUpload(toolId: string) {
    const sourceId = `sources/${tool(toolId)}/${randomBytes(8).toString("hex")}.tgz`;
    const { url, headers, expiresAt } = await this.#s3.uploadLink(sourceId, UPLOAD_TTL_S);
    return { sourceId, url, headers: { ...UPLOAD_HEADERS, ...headers }, expiresAt };
  }

  async uploaded(sourceId: string) {
    if (!SOURCE.test(sourceId)) throw new NotFoundError(`Not a source: ${sourceId}`);
    return this.#s3.size(sourceId);
  }

  async start(toolId: string, sourceId: string): Promise<Build> {
    const m = SOURCE.exec(sourceId);
    if (!m || m[1] !== tool(toolId)) throw new NotFoundError(`Not a source for ${toolId}: ${sourceId}`);
    if ((await this.uploaded(sourceId)) === null) throw new NotFoundError(`Nothing uploaded yet for ${sourceId}`);
    const res = await this.#call<{ build?: CodeBuildBuild }>("codebuild", this.#cfg.region, "StartBuild", {
      projectName: this.#cfg.project,
      buildspecOverride: buildspec(),
      timeoutInMinutesOverride: BUILD_TIMEOUT_MIN,
      environmentVariablesOverride: [
        { name: "KURIKO_BUCKET", value: this.#s3.bucket, type: "PLAINTEXT" },
        { name: "KURIKO_SOURCE", value: sourceId, type: "PLAINTEXT" },
        { name: "KURIKO_TOOL", value: toolId, type: "PLAINTEXT" },
      ],
    });
    if (!res.build?.id) throw new Error("CodeBuild started no build");
    return this.#toBuild(res.build, toolId);
  }

  #checkId(buildId: string) {
    if (!buildId.startsWith(`${this.#cfg.project}:`) || !/^[0-9a-f-]{36}$/.test(buildId.slice(this.#cfg.project.length + 1)))
      throw new NotFoundError(`Not a build: ${buildId}`);
  }

  async #get(buildId: string) {
    this.#checkId(buildId);
    const res = await this.#call<{ builds?: CodeBuildBuild[] }>("codebuild", this.#cfg.region, "BatchGetBuilds", { ids: [buildId] });
    const b = res.builds?.[0];
    if (!b) throw new NotFoundError(`No build ${buildId}`);
    return b;
  }

  async status(buildId: string) {
    return this.#toBuild(await this.#get(buildId));
  }

  async #toBuild(b: CodeBuildBuild, toolId?: string): Promise<Build> {
    const id = b.id!;
    if (!b.buildStatus || RUNNING.has(b.buildStatus)) return { id, state: "running" };
    const artifact = b.exportedEnvironmentVariables?.find((v) => v.name === "KURIKO_ARTIFACT")?.value ?? "";
    const m = this.#artifact.exec(artifact);
    if (b.buildStatus === "SUCCEEDED" && m && m[2] === m[3] && (!toolId || m[1] === toolId)) return { id, state: "succeeded", image: artifact };
    const tail = (await this.log(id)).trimEnd().split("\n").slice(-LOG_TAIL_LINES).join("\n");
    return { id, state: "failed", log: [tail, `Build ${b.buildStatus.toLowerCase().replace(/_/g, " ")}`].filter(Boolean).join("\n") };
  }

  async log(buildId: string) {
    const b = await this.#get(buildId);
    const { groupName, streamName } = b.logs ?? {};
    if (!groupName || !streamName) return "";
    const res = await this.#call<{ events?: { message?: string }[] }>("logs", this.#cfg.region, "GetLogEvents", {
      logGroupName: groupName,
      logStreamName: streamName,
      startFromHead: false,
      limit: MAX_LOG_EVENTS,
    }).catch(() => ({ events: [] }));
    return (res.events ?? []).map((e) => (e.message ?? "").replace(/\n$/, "")).join("\n");
  }

  /** Copies the upload to kept/, which the cleanup rule (sources/ only) leaves alone. A kept source is never replaced. */
  async keep(sourceId: string) {
    if (!SOURCE.test(sourceId)) throw new NotFoundError(`Not a source: ${sourceId}`);
    if ((await this.#s3.size(kept(sourceId))) !== null) return;
    if ((await this.#s3.size(sourceId)) === null) throw new NotFoundError(`Nothing uploaded for ${sourceId}`);
    await this.#s3.copyNew(sourceId, kept(sourceId));
  }

  async source(sourceId: string) {
    if (!SOURCE.test(sourceId)) throw new NotFoundError(`Not a source: ${sourceId}`);
    return (await this.#s3.get(kept(sourceId))) ?? (await this.#s3.get(sourceId));
  }

  async images(toolId: string) {
    const prefix = `artifacts/${tool(toolId)}/`;
    return (await this.#s3.list(prefix))
      .map((k) => /^artifacts\/[^/]+\/([0-9a-f]{64})\.zip$/.exec(k))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => `s3://${this.#s3.bucket}/${m[0]}@sha256:${m[1]}`);
  }

  /**
   * Deletes every version of everything under sources/<id>/, kept/<id>/ and artifacts/<id>/ (the
   * trailing slash keeps it to this tool). The bucket keeps versions, so deleting only the current one
   * would leave the files behind.
   */
  async forget(toolId: string) {
    const id = tool(toolId);
    for (const prefix of [`sources/${id}/`, `kept/${id}/`, `artifacts/${id}/`])
      for (const { key, version } of await this.#s3.versions(prefix)) await this.#s3.deleteVersion(key, version);
  }
}
