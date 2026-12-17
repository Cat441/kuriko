// Finding and reading an install: the Terraform root config for one Kuriko in one cloud project.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The Kuriko checkout this CLI runs from. */
export const REPO = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
/** Marks a folder (normally a git repo shared by whoever runs Kuriko) as the home of installs. */
export const MARKER = "kuriko-installs.json";

/**
 * The installs repo: the nearest folder from here upward holding kuriko-installs.json, else
 * $KURIKO_INSTALLS, else a kuriko-installs checkout next to this Kuriko checkout. Null if none.
 * Each install is a folder in it, named after its project.
 */
export function installsRoot(cwd = process.cwd(), env: Record<string, string | undefined> = process.env): string | null {
  for (let d = resolve(cwd); ; d = dirname(d)) {
    if (existsSync(join(d, MARKER))) return d;
    if (dirname(d) === d) break;
  }
  for (const c of [env.KURIKO_INSTALLS, join(dirname(REPO), "kuriko-installs")]) if (c && existsSync(join(c, MARKER))) return resolve(c);
  return null;
}

export const NO_INSTALLS_REPO =
  "No installs repo found. Installs live in a git repo you share with whoever runs Kuriko:\n" +
  "  clone yours next to the Kuriko checkout (or cd into it), or start one with: kuriko init <folder>";

/** The installs repo, found from the install named with --dir (a path) if there is one, else from here. */
export function requireInstallsRoot(cwd = process.cwd(), dir?: string): string {
  const root = (dir && installsRoot(resolve(cwd, dir))) || installsRoot(cwd);
  if (!root) throw new Error(NO_INSTALLS_REPO);
  return root;
}

/**
 * The install a command means: `--dir` (a path, or just the project ID), else the current directory
 * if it is one, else the only install there is. Throws if that's ambiguous; chooseInstall asks instead.
 */
export function findInstallDir(explicit: string | undefined, cwd = process.cwd(), root = installsRoot(cwd)): string {
  if (explicit) {
    const dir = [resolve(cwd, explicit), root && join(root, explicit)].find((d): d is string => !!d && isInstallDir(d));
    if (!dir) throw new Error(`No Kuriko install at ${explicit}. Run kuriko list to see them.`);
    return dir;
  }
  const found = listInstallDirs(cwd, root);
  if (found.length === 1) return found[0]!;
  if (found.length > 1) throw new Error(`Several installs; choose one with --dir:\n${found.map((d) => `  ${d}`).join("\n")}`);
  throw new Error(root ? "No Kuriko installs yet. Start one with: kuriko install" : NO_INSTALLS_REPO);
}

/** Every install: the current directory if it is one, else every install folder in the installs repo. */
export function listInstallDirs(cwd = process.cwd(), root = installsRoot(cwd)): string[] {
  if (isInstallDir(cwd)) return [cwd];
  if (!root || !existsSync(root)) return [];
  return readdirSync(root).sort().map((d) => join(root, d)).filter(isInstallDir);
}

/** A path as a person would type it: relative to here if inside it, else with ~ for home. */
export function shortPath(path: string, cwd = process.cwd()) {
  const rel = relative(cwd, path);
  if (rel && !rel.startsWith("..")) return rel;
  const home = homedir();
  return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

/**
 * An install Kuriko runs for this company (Managed by Kuriko): its folder has kuriko.json, naming the
 * install, and policy.yaml, but no Terraform (there's nothing here to apply).
 */
export function kurikoRunConfig(dir: string): { project: string; region: string; web?: string; mcp?: string } | null {
  const file = join(dir, "kuriko.json");
  if (existsSync(join(dir, "main.tf")) || !existsSync(file)) return null;
  try {
    const a = JSON.parse(readFileSync(file, "utf8")) as { project?: unknown; region?: unknown; managed?: { installId?: unknown; provisioner?: unknown; web?: string; mcp?: string } };
    if (typeof a.project !== "string" || typeof a.region !== "string" || typeof a.managed?.installId !== "string" || typeof a.managed.provisioner !== "string") return null;
    return { project: a.project, region: a.region, web: a.managed.web, mcp: a.managed.mcp };
  } catch {
    return null;
  }
}

/**
 * The answers kuriko install saved for an Azure or AWS install, before it has written main.tf: it asks
 * everything and makes the state storage first, so a run that stops early leaves only these.
 */
function startedInstall(dir: string): { host: "azure" | "aws"; project: string; region: string } | null {
  const file = join(dir, "kuriko.json");
  if (existsSync(join(dir, "main.tf")) || !existsSync(file)) return null;
  try {
    const a = JSON.parse(readFileSync(file, "utf8")) as { host?: unknown; project?: unknown; region?: unknown };
    return (a.host === "azure" || a.host === "aws") && typeof a.project === "string" && typeof a.region === "string" ? { host: a.host, project: a.project, region: a.region } : null;
  } catch {
    return null;
  }
}

/** Project and region, read from the install's config (no cloud calls). */
export function readConfig(dir: string): { project: string | null; region: string | null } {
  const run = kurikoRunConfig(dir);
  if (run) return run;
  const started = startedInstall(dir);
  if (started) return { project: started.project, region: started.region };
  const main = readFileSync(join(dir, "main.tf"), "utf8");
  const field = (k: string) => new RegExp(`^\\s*${k}\\s*=\\s*"([^"]+)"`, "m").exec(main)?.[1] ?? null;
  // An Azure install names itself and its location instead.
  if (isAzureConfig(main)) return { project: field("name"), region: field("location") };
  // An AWS install by its prefix; its backend's region comes first, and is the install's.
  if (isAwsConfig(main)) return { project: field("prefix"), region: field("region") };
  return { project: field("project_id"), region: field("region") };
}

const isAzureConfig = (main: string) => /backend\s+"azurerm"/.test(main);
const isAwsConfig = (main: string) => /backend\s+"s3"/.test(main);
/** Whether an install's state is in Azure (so reading it needs az, not gcloud). */
export function isAzureInstall(dir: string) {
  const main = join(dir, "main.tf");
  if (!existsSync(main)) return startedInstall(dir)?.host === "azure";
  return isAzureConfig(readFileSync(main, "utf8"));
}

/** Whether an install's state is in AWS (so reading it needs aws, not gcloud). */
export function isAwsInstall(dir: string) {
  const main = join(dir, "main.tf");
  if (!existsSync(main)) return startedInstall(dir)?.host === "aws";
  return isAwsConfig(readFileSync(main, "utf8"));
}

/** Which cloud an install's state is in. */
export const installCloud = (dir: string): "gcp" | "azure" | "aws" => (isAzureInstall(dir) ? "azure" : isAwsInstall(dir) ? "aws" : "gcp");

/** The install's project (and the state bucket in it) has been deleted. */
export const projectGone = (error: string) => /requested project was not found|project .* (was )?not found|has been deleted|DELETE_REQUESTED|NoSuchBucket/i.test(error);

/** How far an install got, from the resources Terraform has recorded. */
export function installStatus(addresses: string[]): "installed" | "partial" | "empty" {
  const managed = addresses.filter((a) => a && !/(^|\.)data\./.test(a));
  if (managed.includes("module.kuriko.google_cloud_run_v2_service.web") && managed.includes("module.kuriko.google_cloud_run_v2_service.gateway")) return "installed";
  if (managed.includes("module.kuriko.azurerm_container_app.web") && managed.includes("module.kuriko.azurerm_container_app.gateway")) return "installed";
  if (managed.includes('module.kuriko.aws_ecs_service.apps["web"]') && managed.includes('module.kuriko.aws_ecs_service.apps["gateway"]')) return "installed";
  return managed.length ? "partial" : "empty";
}

function isInstallDir(dir: string) {
  const main = join(dir, "main.tf");
  return (existsSync(main) && /module\s+"kuriko"/.test(readFileSync(main, "utf8"))) || !!kurikoRunConfig(dir) || !!startedInstall(dir);
}

/** Whether the install's config lets `-var deletion_protection=false` through to the module. */
export function passesDeletionProtection(dir: string) {
  const main = readFileSync(join(dir, "main.tf"), "utf8");
  return /variable\s+"deletion_protection"/.test(main) && /deletion_protection\s*=\s*var\.deletion_protection/.test(main);
}

/** Where Terraform keeps this install's state, from `terraform init`. */
export function stateBucket(dir: string): string | null {
  try {
    const s = JSON.parse(readFileSync(join(dir, ".terraform", "terraform.tfstate"), "utf8"));
    return s?.backend?.type === "gcs" ? `gs://${s.backend.config.bucket}/${s.backend.config.prefix ?? ""}` : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- Terraform state (terraform show -json)

export interface StateResource {
  address: string;
  mode: "managed" | "data";
  type: string;
  values: Record<string, unknown>;
}
interface StateModule {
  resources?: StateResource[];
  child_modules?: StateModule[];
}
export interface State {
  values?: { root_module?: StateModule };
}

/** Every resource in the state, at any depth: modules can hold modules (AWS's tools bucket is module.kuriko.module.tools). */
export function resources(state: State): StateResource[] {
  const all = (m: StateModule | undefined): StateResource[] => [...(m?.resources ?? []), ...(m?.child_modules ?? []).flatMap(all)];
  return all(state.values?.root_module);
}
