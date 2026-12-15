import { randomBytes } from "node:crypto";
import type { ToolAddresses } from "@kuriko/adapter-core";
import { getDomain } from "tldts";

const TAG = /^t-[0-9a-f]{8}$/;
const DOMAIN = /^(?=.{1,200}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * The registrable domain browsers treat as one site (acme.com, acme.co.uk), from the Public Suffix List,
 * private suffixes included (as browsers use it): what a cookie set by a page can reach at most.
 */
export function siteOf(host: string): string | null {
  return getDomain(host, { allowPrivateDomains: true });
}

/**
 * On AWS, each tool's address is a name under the install's tools domain: https://t-<8 hex>.<tools
 * domain>, a wildcard that points at the CloudFront distribution in front of the gateway (Web Functions
 * can't take custom domains, and a function has at most 10 endpoints, far too few for a pool). Every
 * name is its own origin, and there's no pool: any unused tag is an address already.
 *
 * The tools domain must be a site of its own, apart from the gateway's: a page on t-1.tools.acme.com
 * could set cookies for all of acme.com, reaching Kuriko and every other app the company runs there.
 * So the tools domain's registrable domain (acme-tools.com) may not be the gateway's (acme.com).
 */
export class AwsAddresses implements ToolAddresses {
  readonly #domain: string;

  constructor(toolsDomain: string, gatewayUrl: string) {
    const domain = toolsDomain.toLowerCase().replace(/\.$/, "");
    if (!DOMAIN.test(domain)) throw new Error(`Not a domain for tools' addresses: "${toolsDomain}"`);
    const site = siteOf(domain);
    if (!site) throw new Error(`The tools domain ${domain} is a public suffix: browsers won't let a site live there. Use a domain of the company's own, such as acme-tools.com.`);
    const gateway = new URL(gatewayUrl);
    if (gateway.protocol !== "https:") throw new Error(`The gateway's address (${gatewayUrl}) must be https`);
    if (siteOf(gateway.hostname) === site)
      throw new Error(
        `The tools domain (${domain}) is part of the same site as the gateway (${gateway.hostname}): both are ${site}. A tool could then set cookies for all of ${site}, reaching Kuriko and anything else there. Use a domain of its own for tools, such as ${site.replace(/^([^.]+)/, "$1-tools")}.`,
      );
    this.#domain = domain;
  }

  origin(_gatewayUrl: string, tag: string) {
    if (!TAG.test(tag)) throw new Error(`Not a tool address tag: ${tag}`);
    return `https://${tag}.${this.#domain}`;
  }

  /** Any tag not taken: the wildcard already answers at every name under the tools domain. */
  free(taken: ReadonlySet<string>) {
    for (;;) {
      const tag = `t-${randomBytes(4).toString("hex")}`;
      if (!taken.has(tag)) return tag;
    }
  }

  isToolHost(host: string) {
    const h = host.toLowerCase().replace(/:443$/, "");
    const dot = h.indexOf(".");
    return dot > 0 && TAG.test(h.slice(0, dot)) && h.slice(dot + 1) === this.#domain;
  }
}
