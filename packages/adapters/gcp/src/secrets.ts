import { NotFoundError, type SecretRef, type Secrets } from "@kuriko/adapter-core";
import type { Call } from "./api.ts";

const SECRET_NAME = /^projects\/[a-z0-9-]+\/secrets\/[A-Za-z0-9_-]+$/;
const VERSION = /^(latest|[0-9]+)$/;

/** Secret Manager, read-only. Refs are resource names: `projects/<project>/secrets/<name>`. */
export class GcpSecrets implements Secrets {
  readonly #call: Call;
  readonly #project: string;
  constructor(call: Call, project: string) {
    this.#call = call;
    this.#project = project;
  }

  ref(name: string): SecretRef {
    return { id: `projects/${this.#project}/secrets/${name}` };
  }

  async read(ref: SecretRef) {
    // Strict format, so a stored ref can never be bent into a different API path.
    if (!SECRET_NAME.test(ref.id)) throw new NotFoundError(`Not a Secret Manager secret name: ${ref.id}`);
    const version = ref.version ?? "latest";
    if (!VERSION.test(version)) throw new NotFoundError(`Not a secret version: ${version}`);
    const res = await this.#call<{ payload?: { data?: string } }>(
      "GET",
      `https://secretmanager.googleapis.com/v1/${ref.id}/versions/${version}:access`,
    );
    return Buffer.from(res.payload?.data ?? "", "base64").toString("utf8");
  }
}
