// kuriko list: your installs, and how far each got.
import { requireSignIn } from "./gcp.ts";
import { NO_INSTALLS_REPO, installsRoot, listInstallDirs, shortPath } from "./installs.ts";
import { inspectAll } from "./status.ts";
import { bold, dim, green, say, yellow } from "./ui.ts";

export async function list() {
  if (!installsRoot()) {
    say(NO_INSTALLS_REPO);
    return;
  }
  const dirs = listInstallDirs();
  if (!dirs.length) {
    say(`No Kuriko installs yet. Start one with: ${bold("kuriko install")}`);
    return;
  }
  await requireSignIn({ terraformOnly: true });
  const rows = await inspectAll(dirs);
  const label = {
    installed: green("● installed"),
    partial: yellow("◐ partly installed: run install to continue, or destroy"),
    empty: dim("○ not installed (or destroyed)"),
    gone: dim("○ project deleted"),
    unknown: yellow("? unknown"),
  };
  for (const r of rows) {
    say(`\n${bold(r.project)} ${dim(r.region)}  ${label[r.status]}`);
    if (r.web) say(`  web  ${r.web}`);
    if (r.mcp) say(`  mcp  ${r.mcp}`);
    if (r.detail) say(r.status === "gone" || r.status === "installed" ? dim(`  ${r.detail}`) : `  ${yellow("!")} ${r.detail}`);
    say(dim(`  dir  ${shortPath(r.dir)}`));
  }
}
