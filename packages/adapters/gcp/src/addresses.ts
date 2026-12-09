import type { ToolAddresses } from "@kuriko/adapter-core";

const TAG = /^t-[0-9a-f]{8}$/;
/** A tool's address on Cloud Run: the tag comes first, then ---. */
const TOOL_HOST = /^t-[0-9a-f]{8}---/i;
/** A Cloud Run address: <service>-<project number>.<region>.run.app. */
const RUN_HOST = /^[a-z][a-z0-9-]*-[0-9]+\.[a-z0-9-]+\.run\.app$/;

/**
 * Each tool's address is a tag on the gateway's own service that follows its latest revision:
 * https://<tag>---<gateway host>. Every tag is its own hostname, and *.run.app is on the Public Suffix
 * List, so browsers treat each as its own site. Upgrading the gateway needn't touch them.
 *
 * The tags are a pool that Terraform keeps on the gateway's service (`tool_address_tags`, topped up
 * by kuriko install and upgrade), and that it also hands the gateway as a setting. The gateway only
 * picks free ones. It never changes its own service: on Cloud Run any change to a service needs
 * the right to act as its service account, and a gateway with that could redeploy itself with any
 * image it can read (seen on kuriko-3389, even for a traffic-only change).
 */
export class GcpAddresses implements ToolAddresses {
  readonly #tags: readonly string[];

  constructor(tags: readonly string[]) {
    const bad = tags.filter((t) => !TAG.test(t));
    if (bad.length) throw new Error(`Not tool address tags: ${bad.join(", ")}`);
    this.#tags = tags;
  }

  origin(gatewayUrl: string, tag: string) {
    if (!TAG.test(tag)) throw new Error(`Not a tool address tag: ${tag}`);
    const u = new URL(gatewayUrl);
    if (u.protocol !== "https:" || !RUN_HOST.test(u.host))
      throw new Error(`The gateway's address (${gatewayUrl}) isn't a Cloud Run address like kuriko-gateway-123.europe-west2.run.app, so tools can't have addresses under it.`);
    return `https://${tag}---${u.host}`;
  }

  free(taken: ReadonlySet<string>) {
    return this.#tags.find((t) => !taken.has(t)) ?? null;
  }

  isToolHost(host: string) {
    return TOOL_HOST.test(host);
  }
}
