// kuriko init: makes a folder the installs repo, shared through git by whoever runs Kuriko.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { run } from "./exec.ts";
import { MARKER, installsRoot, shortPath } from "./installs.ts";
import { bold, done, say } from "./ui.ts";

const README = `# Kuriko installs

One folder per Kuriko install, named after its cloud project, made and changed by the \`kuriko\` CLI.
Each holds the install's answers (\`kuriko.json\`) and its access (\`policy.yaml\`). An install in your
own cloud also has the Terraform config generated from them. One Kuriko runs for you (Managed by
Kuriko) has no Terraform: Kuriko runs that part. No secrets anywhere here: those stay in the
install's secret manager.

Who can clone this repo can see the installs. Changing one needs permissions on its cloud project
(your own cloud), or being one of its Kuriko admins (an install Kuriko runs).

\`\`\`bash
kuriko list                 # every install here, with its live status
kuriko policy plan          # what applying policy.yaml would change (then: kuriko policy apply)
kuriko secret set <name>    # a data source's credential, into the install's secret manager
kuriko upgrade              # move one in your own cloud to the Kuriko version you have
\`\`\`

Clone it next to your Kuriko checkout, or run \`kuriko\` from inside it.
`;

/** Makes `dir` an installs folder (marker, .gitignore, README). Returns whether it's inside a git repo. */
export async function makeInstallsFolder(dir: string): Promise<{ isRepo: boolean }> {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, MARKER), JSON.stringify({ kuriko: "installs", version: 1 }, null, 2) + "\n");
  writeFileSync(join(dir, ".gitignore"), ".terraform/\n.kuriko-*.plan\n");
  if (!existsSync(join(dir, "README.md"))) writeFileSync(join(dir, "README.md"), README);
  try {
    await run("git", ["-C", dir, "rev-parse", "--git-dir"]);
    return { isRepo: true };
  } catch {
    return { isRepo: false };
  }
}

export async function init(target = ".") {
  const dir = resolve(target);
  const existing = installsRoot(dir);
  if (existing === dir) {
    done(`${shortPath(dir)} is already an installs repo`);
    return;
  }
  const { isRepo } = await makeInstallsFolder(dir);
  done(`${shortPath(dir)} is now an installs repo`);
  say(`
  Share it through git: whoever can clone it can see your installs (changing one also needs
  permissions on its cloud project). ${isRepo ? "Commit these files and push." : `Make it a git repo: ${bold(`git -C ${shortPath(dir)} init`)}, then add a private remote.`}`);
}
