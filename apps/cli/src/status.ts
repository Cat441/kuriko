// How far each install got, read from its Terraform state (in its cloud state bucket), and the
// install menu every command uses: each install with its status, the ones a command can't act on
// shown dimmed.
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { CommandError, run } from "./exec.ts";
import * as aws from "./aws.ts";
import * as azure from "./azure.ts";
import { requireSignIn } from "./gcp.ts";
import { findInstallDir, installCloud, installStatus, kurikoRunConfig, listInstallDirs, projectGone, readConfig, shortPath } from "./installs.ts";
import { select, spinning } from "./ui.ts";

export type Status = ReturnType<typeof installStatus> | "gone" | "unknown";

export interface InstallInfo {
  dir: string;
  /** In Azure or AWS, where only some commands work so far. */
  cloud?: "azure" | "aws";
  project: string;
  region: string;
  status: Status;
  detail?: string;
  web?: string;
  mcp?: string;
}

export const STATUS_TEXT: Record<Status, { mark: string; text: string }> = {
  installed: { mark: "●", text: "installed" },
  partial: { mark: "◐", text: "partly installed" },
  empty: { mark: "○", text: "not installed" },
  gone: { mark: "○", text: "project deleted" },
  unknown: { mark: "?", text: "status unknown" },
};

export async function inspectInstall(dir: string): Promise<InstallInfo> {
  const { project, region } = readConfig(dir);
  const info: InstallInfo = { dir, project: project ?? basename(dir), region: region ?? "?", status: "unknown", ...(installCloud(dir) !== "gcp" ? { cloud: installCloud(dir) as "azure" | "aws" } : {}) };
  // Kuriko runs it: there's no state here to read, and Kuriko keeps it installed and up to date.
  const byKuriko = kurikoRunConfig(dir);
  if (byKuriko) return { ...info, status: "installed", web: byKuriko.web, mcp: byKuriko.mcp, detail: "run by Kuriko (Managed by Kuriko)" };
  if (!existsSync(join(dir, ".terraform"))) return { ...info, detail: "Terraform isn't set up here yet (run install to continue)" };
  try {
    // Both read the state from the cloud (the install's state bucket), so this is current.
    const [addresses, outputs] = await Promise.all([
      run("terraform", ["state", "list", "-no-color"], { cwd: dir }),
      run("terraform", ["output", "-json"], { cwd: dir }).then((o) => JSON.parse(o) as Record<string, { value: unknown }>),
    ]);
    info.status = installStatus(addresses.split("\n"));
    if (info.status === "installed") {
      info.web = String(outputs.web_url?.value ?? "");
      info.mcp = String(outputs.mcp_url?.value ?? "");
    }
  } catch (e) {
    const reason = e instanceof CommandError ? e.reason : String(e);
    if (projectGone(reason)) return { ...info, status: "gone", detail: `Delete the leftover config when you're done with it: rm -r ${shortPath(dir)}` };
    info.detail = `Couldn't read its state: ${reason}`;
  }
  return info;
}

/**
 * Signs in to what reading these installs' state needs: Terraform's Google sign-in for installs in
 * Google Cloud, az for installs in Azure, aws for installs in AWS. Installs Kuriko runs have no state here to read.
 */
export async function requireStateSignIn(dirs: string[]) {
  const own = dirs.filter((d) => !kurikoRunConfig(d));
  const clouds = new Set(own.map(installCloud));
  if (clouds.has("gcp")) await requireSignIn({ terraformOnly: true });
  if (clouds.has("azure")) await azure.requireSignIn();
  if (clouds.has("aws")) await aws.requireSignIn();
}

export const inspectAll = (dirs: string[]) =>
  spinning(`Reading ${dirs.length} install${dirs.length === 1 ? "" : "s"}`, () => Promise.all(dirs.map(inspectInstall)));

/**
 * The install a command acts on: `--dir` if given, else a menu of every install with its status.
 * Installs whose status isn't in `usable` are shown dimmed with `why[status]`, and can't be picked;
 * so are installs in Azure and AWS, unless the command works there (`azure`, `aws`).
 */
export async function chooseInstall(
  explicit: string | undefined,
  question: string,
  usable: Status[],
  why: Partial<Record<Status, string>> = {},
  opts: { azure?: boolean; aws?: boolean } = {},
): Promise<string> {
  if (explicit) return findInstallDir(explicit);
  const dirs = listInstallDirs();
  if (!dirs.length) return findInstallDir(undefined); // throws "no installs yet"
  await requireStateSignIn(dirs);
  const infos = await inspectAll(dirs);
  const notHere = (i: InstallInfo) => (i.cloud === "azure" && !opts.azure) || (i.cloud === "aws" && !opts.aws);
  const cloudName = (i: InstallInfo) => (i.cloud === "aws" ? "AWS" : "Azure");
  const ok = infos.filter((i) => usable.includes(i.status) && !notHere(i));
  if (!ok.length)
    throw new Error(`None of your installs can be used for this:\n${infos.map((i) => `  ${i.project}: ${notHere(i) ? `in ${cloudName(i)}, where this command doesn't work yet` : STATUS_TEXT[i.status].text}`).join("\n")}`);
  if (infos.length === 1) return infos[0]!.dir;
  return select(
    question,
    infos.map((i) => {
      const s = STATUS_TEXT[i.status];
      const can = usable.includes(i.status) && !notHere(i);
      const reason = notHere(i) ? `not on ${cloudName(i)} yet` : why[i.status];
      return { label: i.project, value: i.dir, disabled: !can, hint: `${i.region}  ${s.mark} ${s.text}${!can && reason ? `: ${reason}` : ""}` };
    }),
  );
}
