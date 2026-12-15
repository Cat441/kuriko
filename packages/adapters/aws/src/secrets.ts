import { NotFoundError, type SecretRef, type Secrets } from "@kuriko/adapter-core";
import { ACCOUNT, AwsApiError, REGION, type AwsJsonCall } from "./api.ts";

/** Secrets Manager's rules for a name; an ARN ends with the name and AWS's random "-xxxxxx". */
const NAME = /^[A-Za-z0-9/_+=.@-]{1,512}$/;
const ARN = /^arn:(aws|aws-cn|aws-us-gov):secretsmanager:([a-z0-9-]+):(\d{12}):secret:([A-Za-z0-9/_+=.@-]{1,519})$/;
/** A version is its id (a UUID) or a staging label (AWSCURRENT, AWSPREVIOUS or the team's own). */
const VERSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAGE = /^[A-Za-z0-9_+=.@-]{1,256}$/;

export interface AwsSecretsConfig {
  region: string;
  /** The install's own account. */
  account: string;
  /**
   * Other secrets a data source's ref may name, as ARNs (Terraform's data_source_secrets): exact, or
   * ending in "*" for every secret under a prefix. Lets a team keep a secret where it already is,
   * another account or region included.
   */
  dataSourceSecrets?: readonly string[];
}

/**
 * Secrets Manager, read-only. Kuriko's own secrets are named in its own account and region (`ref`
 * gives just the name); a data source's ref is a secret's full ARN, which must be in the install's own
 * account and region or listed in `dataSourceSecrets`. Anything else is refused before AWS is called.
 * IAM grants the gateway each secret on its own as well (rule 1): this is the second wall.
 */
export class AwsSecrets implements Secrets {
  readonly #call: AwsJsonCall;
  readonly #cfg: AwsSecretsConfig;
  readonly #allowed: readonly string[];

  constructor(call: AwsJsonCall, cfg: AwsSecretsConfig) {
    if (!REGION.test(cfg.region)) throw new Error(`Not an AWS region: "${cfg.region}"`);
    if (!ACCOUNT.test(cfg.account)) throw new Error(`Not an AWS account id: "${cfg.account}"`);
    for (const a of cfg.dataSourceSecrets ?? []) if (!ARN.test(a.replace(/\*$/, "x"))) throw new Error(`Not a Secrets Manager ARN (or ARN prefix ending in *): "${a}"`);
    this.#call = call;
    this.#cfg = cfg;
    this.#allowed = cfg.dataSourceSecrets ?? [];
  }

  ref(name: string): SecretRef {
    return { id: name };
  }

  async read(ref: SecretRef) {
    const { id, region } = this.#parse(ref);
    const version = ref.version;
    if (version !== undefined && !VERSION_ID.test(version) && !STAGE.test(version)) throw new NotFoundError(`Not a Secrets Manager version: ${version}`);
    try {
      const res = await this.#call<{ SecretString?: string; SecretBinary?: string }>("secretsmanager", region, "GetSecretValue", {
        SecretId: id,
        ...(version === undefined ? {} : VERSION_ID.test(version) ? { VersionId: version } : { VersionStage: version }),
      });
      if (res.SecretString === undefined) throw new Error(`${id} holds binary data, not text: store it as a secret string`);
      return res.SecretString;
    } catch (e) {
      if (e instanceof AwsApiError && e.type === "ResourceNotFoundException") throw new NotFoundError(`${id} doesn't exist`);
      // The gateway is granted secrets one by one, so AWS won't say whether one it can't read exists.
      if (e instanceof AwsApiError && e.type === "AccessDeniedException")
        throw new NotFoundError(`${id} doesn't exist, or this install isn't allowed to read it (each secret is granted on its own: Terraform's data_source_secrets)`);
      throw e;
    }
  }

  /** Strict, so a stored ref can't be bent into another account, region or API. */
  #parse(ref: SecretRef) {
    const id = ref.id;
    if (NAME.test(id) && !id.startsWith("arn:")) return { id, region: this.#cfg.region };
    const m = ARN.exec(id);
    if (!m) throw new NotFoundError(`Not a Secrets Manager secret name or ARN: ${id}`);
    const [, , region, account] = m as unknown as [string, string, string, string];
    const own = region === this.#cfg.region && account === this.#cfg.account;
    const listed = this.#allowed.some((a) => (a.endsWith("*") ? id.startsWith(a.slice(0, -1)) : id === a));
    if (!own && !listed) throw new NotFoundError(`${id} isn't in this install's account and region, nor in its data_source_secrets`);
    return { id, region };
  }
}
