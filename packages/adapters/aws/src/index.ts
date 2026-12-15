import { awsJsonCall } from "./api.ts";
import { credentialSource, type CredentialSource } from "./credentials.ts";
import { AwsKeys } from "./keys.ts";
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
