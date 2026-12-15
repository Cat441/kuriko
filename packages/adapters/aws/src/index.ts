import { setting, type CloudAdapter, type Env, type FrontDoor } from "@kuriko/adapter-core";
import { AwsAddresses } from "./addresses.ts";
import { awsJsonCall, awsRestCall } from "./api.ts";
import { AwsBuilder } from "./builder.ts";
import { credentialSource, type CredentialSource } from "./credentials.ts";
import { AwsDeployEvents } from "./events.ts";
import { AwsKeys } from "./keys.ts";
import { AwsRuntime } from "./runtime.ts";
import { AwsSecrets } from "./secrets.ts";

export { ACCOUNT, AwsApiError, awsJsonCall, awsRestCall, REGION, type AwsJsonCall, type AwsJsonService, type AwsRestCall, type AwsRestService } from "./api.ts";
export { containerUrl, credentialSource, type CredentialSource } from "./credentials.ts";
export { AwsAddresses, siteOf } from "./addresses.ts";
export { AwsBuilder, BUILD_SCRIPT, buildspec, type AwsBuilderConfig } from "./builder.ts";
export { AwsDeployEvents, type AwsEventsConfig } from "./events.ts";
export { AwsKeys } from "./keys.ts";
export { S3Bucket, type S3Config } from "./s3.ts";
export { AwsRuntime, type AwsRuntimeConfig } from "./runtime.ts";
export { AwsSecrets, type AwsSecretsConfig } from "./secrets.ts";
export { EMPTY_SHA256, presign, sha256Hex, sign, uriEncode, type AwsCredentials, type PresignOptions, type SignableRequest, type SignOptions } from "./sigv4.ts";

export interface SecretsAndKeysConfig {
  region: string;
  /** The install's own account id. */
  account: string;
  /** The ARN of the install's KMS key (or an alias for it), which seals people's tokens. */
  kmsKey: string;
  /** Data sources' secret ARNs (or prefixes ending in *) outside the install's own account and region. */
  dataSourceSecrets?: readonly string[];
  /** For tests: where credentials come from (default: Lambda, ECS, else the AWS CLI), and how AWS is reached. */
  credentials?: CredentialSource;
  fetch?: typeof fetch;
}

/** Secrets from Secrets Manager and keys from KMS: the first part of the AWS adapter (#168). */
export function createSecretsAndKeys(cfg: SecretsAndKeysConfig) {
  const call = awsJsonCall(cfg.credentials ?? credentialSource(process.env), cfg.fetch);
  return {
    secrets: new AwsSecrets(call, { region: cfg.region, account: cfg.account, ...(cfg.dataSourceSecrets ? { dataSourceSecrets: cfg.dataSourceSecrets } : {}) }),
    keys: new AwsKeys(call, cfg.kmsKey, { region: cfg.region, account: cfg.account }),
  };
}

/**
 * The headers CloudFront's viewer-request function puts the browser's Host and Authorization in (see
 * README, "Tools' addresses and the front door"). The install's Terraform writes that function with
 * these same names.
 */
export const FRONT_DOOR: FrontDoor = { hostHeader: "x-forwarded-host", authorizationHeader: "x-kuriko-authorization" };

export interface AwsAdapterConfig {
  region: string;
  /** The install's own account id. */
  account: string;
  /** Starts the name of every tool's function (<prefix>-tool-<id>), which the gateway's role is limited to. */
  prefix: string;
  /** The versioned bucket for tools' sources and built zips. */
  bucket: string;
  /** Kuriko's CodeBuild project. */
  buildProject: string;
  /** The role every tool runs as: it may only write the tools' logs. */
  toolsRole: string;
  /** The tools' log group (and its <name>.local companion), made beforehand. */
  toolsLogGroup: string;
  /** An egress network connector's versioned ARN, for installs that keep tools off the internet. */
  egressConnector?: string;
  /** The KMS key (ARN or alias) that seals people's tokens. */
  kmsKey: string;
  /** The Secrets Manager secret (in the install's account and region) holding the deploy events' key. */
  eventsKeySecret: string;
  /** Data sources' secret ARNs (or prefixes ending in *) outside the install's account and region. */
  dataSourceSecrets?: readonly string[];
  /** The tools' own domain (a site apart from the gateway's): tools' addresses are t-<8 hex>.<toolsDomain>. */
  toolsDomain: string;
  /** The gateway's public address (https), behind CloudFront. */
  gatewayUrl: string;
  /** Newest revisions per tool that keep a preview, besides the live one (default PREVIEWS_KEPT). */
  previewsKept?: number;
  /** For tests: where credentials come from (default: Lambda, ECS, else the AWS CLI), and how AWS is reached. */
  credentials?: CredentialSource;
  fetch?: typeof fetch;
}

/**
 * Lambda Web Functions (tools), CodeBuild and S3 (their builds), Secrets Manager (credentials, read-only),
 * KMS (people's tokens), EventBridge (deploy events), tools' addresses under the tools domain, and
 * CloudFront as the only way in. One credential source for everything: the gateway's own role.
 */
export function createAwsAdapter(cfg: AwsAdapterConfig): CloudAdapter {
  const credentials = cfg.credentials ?? credentialSource(process.env);
  const json = awsJsonCall(credentials, cfg.fetch);
  const { region, account } = cfg;
  const secrets = new AwsSecrets(json, { region, account, ...(cfg.dataSourceSecrets ? { dataSourceSecrets: cfg.dataSourceSecrets } : {}) });
  return {
    name: "aws",
    runtime: new AwsRuntime(awsRestCall(credentials, cfg.fetch), credentials, {
      region,
      account,
      prefix: cfg.prefix,
      bucket: cfg.bucket,
      executionRole: cfg.toolsRole,
      logGroup: cfg.toolsLogGroup,
      ...(cfg.egressConnector ? { egressConnector: cfg.egressConnector } : {}),
      ...(cfg.previewsKept !== undefined ? { previewsKept: cfg.previewsKept } : {}),
    }),
    addresses: new AwsAddresses(cfg.toolsDomain, cfg.gatewayUrl),
    builder: new AwsBuilder({ region, bucket: cfg.bucket, project: cfg.buildProject, credentials, ...(cfg.fetch ? { fetch: cfg.fetch } : {}) }),
    secrets,
    keys: new AwsKeys(json, cfg.kmsKey, { region, account }),
    // Read at each call, so a rotated key takes effect without a restart.
    events: new AwsDeployEvents({ region, account, bucket: cfg.bucket, project: cfg.buildProject, key: () => secrets.read(secrets.ref(cfg.eventsKeySecret)) }),
    frontDoor: FRONT_DOOR,
  };
}

/**
 * The adapter from the gateway's settings, as the install's Terraform sets them. Credentials come from
 * the gateway's own role, wherever it runs (see credentialSource).
 */
export function fromEnv(env: Env): CloudAdapter {
  const list = (name: string) => setting(env, name, "").split(",").map((s) => s.trim()).filter(Boolean);
  const egress = setting(env, "KURIKO_AWS_EGRESS_CONNECTOR", "");
  return createAwsAdapter({
    region: setting(env, "KURIKO_AWS_REGION"),
    account: setting(env, "KURIKO_AWS_ACCOUNT"),
    prefix: setting(env, "KURIKO_AWS_PREFIX"),
    bucket: setting(env, "KURIKO_AWS_BUCKET"),
    buildProject: setting(env, "KURIKO_AWS_BUILD_PROJECT"),
    toolsRole: setting(env, "KURIKO_AWS_TOOLS_ROLE"),
    toolsLogGroup: setting(env, "KURIKO_AWS_TOOLS_LOG_GROUP"),
    ...(egress ? { egressConnector: egress } : {}),
    kmsKey: setting(env, "KURIKO_AWS_KMS_KEY"),
    eventsKeySecret: setting(env, "KURIKO_AWS_EVENTS_KEY_SECRET"),
    dataSourceSecrets: list("KURIKO_AWS_DATA_SOURCE_SECRETS"),
    toolsDomain: setting(env, "KURIKO_AWS_TOOLS_DOMAIN"),
    // The gateway's own address, as it's told everywhere else: tools' addresses must be a site apart from it.
    gatewayUrl: setting(env, "PUBLIC_URL"),
    credentials: credentialSource(env),
  });
}
