// Whether this CLI is a published release or runs from a Kuriko checkout, and what follows from it.
//
// A release (the bundled `kuriko` npm package) knows its own version, ships the Terraform module
// inside it, and installs pull Kuriko's private images through their own Artifact Registry with a
// per-customer token. From a checkout (development), the version is the commit, the module is the
// checkout's, and images are built from source and pushed to the install's own registry.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { REPO } from "./installs.ts";

declare const __KURIKO_RELEASE__: { version: string } | undefined;

/** Set by the release build; null when running from a checkout. */
export let RELEASE: { version: string } | null = typeof __KURIKO_RELEASE__ === "undefined" ? null : __KURIKO_RELEASE__;

/**
 * Kuriko's registry (Kuriko's own service): each install pulls Kuriko's images through its own Artifact
 * Registry, with an access key Kuriko issues. Keys identify themselves, so the username is fixed.
 * KURIKO_REGISTRY_HOST points a run at another (a test) registry.
 */
const REGISTRY_HOST = process.env.KURIKO_REGISTRY_HOST || "registry.kuriko.dev";
export const RELEASE_REGISTRY = {
  upstream: `https://${REGISTRY_HOST}`,
  host: REGISTRY_HOST,
  // A test registry may keep the images elsewhere, and sign in with another name and another kind of key.
  owner: process.env.KURIKO_REGISTRY_HOST && process.env.KURIKO_REGISTRY_OWNER ? process.env.KURIKO_REGISTRY_OWNER : "usekuriko",
  username: process.env.KURIKO_REGISTRY_HOST && process.env.KURIKO_REGISTRY_USERNAME ? process.env.KURIKO_REGISTRY_USERNAME : "kuriko",
  test: !!process.env.KURIKO_REGISTRY_HOST,
} as const;
/**
 * The ID an install sends its usage report with (docs/telemetry.md), made from its access key. It
 * can send reports and nothing else: it can't pull images, and the key can't be worked out from it.
 * So kuriko-web gets this, in plain settings, and never the key. Kuriko's registry makes the same ID
 * from the key's stored hash.
 */
export const usageReportId = (accessKey: string) =>
  createHash("sha256").update(`kuriko-usage:${createHash("sha256").update(accessKey).digest("hex")}`).digest("hex");

/** Where an install keeps its registry token (Secret Manager). */
export const RELEASE_TOKEN_SECRET = "kuriko-release-token";

/** The Terraform module: inside the package for a release, the checkout's own otherwise. */
export let MODULE_DIR = RELEASE ? fileURLToPath(new URL("./module", import.meta.url)) : join(REPO, "infra/terraform/gcp");
/** The Azure and AWS modules, the same way. */
const AZURE_MODULE_DIR = () => (RELEASE ? fileURLToPath(new URL("./module-azure", import.meta.url)) : join(REPO, "infra/terraform/azure"));
const AWS_MODULE_DIR = () => (RELEASE ? fileURLToPath(new URL("./module-aws", import.meta.url)) : join(REPO, "infra/terraform/aws"));

/**
 * Makes this process behave as release `version`, with the module at `moduleDir`. Only for Kuriko's
 * provisioner (Managed by Kuriko), which runs this code from source but installs a released version.
 */
export function useRelease(version: string, moduleDir: string) {
  if (!isRelease(version)) throw new Error(`Not a release version: ${version}`);
  RELEASE = { version };
  MODULE_DIR = moduleDir;
}

/** Where an install's config points for the module. A release copies it into the install folder. */
export const VENDORED_MODULE = ".kuriko/module";

/**
 * Makes the module available to an install and returns the source path its main.tf should use.
 * A release writes its module into the install folder, so the installs repo shows exactly what is
 * applied and needs nothing else to run; a checkout points at its own copy.
 */
export function prepareModule(installDir: string, cloud: "gcp" | "azure" | "aws" = "gcp"): string {
  const from = cloud === "azure" ? AZURE_MODULE_DIR() : cloud === "aws" ? AWS_MODULE_DIR() : MODULE_DIR;
  if (!RELEASE) return relative(installDir, from);
  const target = join(installDir, VENDORED_MODULE);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  cpSync(from, target, { recursive: true, filter: (src) => !/[/\\]\.terraform([/\\]|$)/.test(src) });
  if (!existsSync(join(target, "main.tf"))) throw new Error(`The Terraform module wasn't found in this package (${from}).`);
  return `./${VENDORED_MODULE}`;
}

/** Release versions are semver; a development build's version is a commit. */
export const isRelease = (v: string) => /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(v);

/** Compares two release versions: negative if a is older, 0 if the same, positive if newer. */
export function compareReleases(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre] = v.split("-", 2);
    return { nums: core!.split(".").map(Number), pre: pre ?? null };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i]! - y.nums[i]!;
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1; // 1.0.0 is newer than 1.0.0-rc.1
  if (y.pre === null) return -1;
  return x.pre < y.pre ? -1 : 1;
}
