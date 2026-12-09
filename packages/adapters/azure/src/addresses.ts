import type { ToolAddresses } from "@kuriko/adapter-core";

const TAG = /^t-[0-9a-f]{8}$/;
/** A Container Apps address: <app>.<environment>.<region>.azurecontainerapps.io (no "--" in an app's name). */
const APPS_HOST = /^((?!.*--)[a-z][a-z0-9-]{0,30}[a-z0-9])\.([a-z0-9-]+\.[a-z0-9]+\.azurecontainerapps\.io)$/;
/** A tool's address: a label on some app, <app>---<tag>.… */
const TOOL_HOST = /^[a-z][a-z0-9-]*---t-[0-9a-f]{8}\./i;

/**
 * Each tool's address is a label on the gateway's own Container App: https://<app>---<tag>.<environment
 * domain>, which Azure routes to the revision the label names. Every label is its own hostname, so its
 * own origin. (Unlike Cloud Run's run.app, azurecontainerapps.io isn't on the Public Suffix List: tools
 * are separate origins but one site. Kuriko's own protections are per origin; see the README.)
 *
 * The labels are a pool that Terraform keeps on the gateway's app (tool_address_tags, topped up by
 * kuriko install and upgrade) and hands the gateway as a setting; the gateway only picks free ones and
 * never changes its own app. A label names one revision (a label on "latest" is accepted but never
 * answers), so upgrading the gateway moves every label to the new revision once it's running.
 */
export class AzureAddresses implements ToolAddresses {
  readonly #tags: readonly string[];

  constructor(tags: readonly string[]) {
    const bad = tags.filter((t) => !TAG.test(t));
    if (bad.length) throw new Error(`Not tool address tags: ${bad.join(", ")}`);
    this.#tags = tags;
  }

  origin(gatewayUrl: string, tag: string) {
    if (!TAG.test(tag)) throw new Error(`Not a tool address tag: ${tag}`);
    const u = new URL(gatewayUrl);
    const m = APPS_HOST.exec(u.host);
    if (u.protocol !== "https:" || !m)
      throw new Error(`The gateway's address (${gatewayUrl}) isn't a Container Apps address like kuriko-gateway.happyhill-1a2b3c4d.uksouth.azurecontainerapps.io, so tools can't have addresses under it.`);
    return `https://${m[1]}---${tag}.${m[2]}`;
  }

  free(taken: ReadonlySet<string>) {
    return this.#tags.find((t) => !taken.has(t)) ?? null;
  }

  isToolHost(host: string) {
    return TOOL_HOST.test(host);
  }
}
