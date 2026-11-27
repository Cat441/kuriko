// Run by dev:down and dev:reset. The dev database doesn't outlive `docker compose down`, so what the
// local cloud deployed goes with it: its tool containers and its saved state (~/.kuriko/local-cloud/<checkout>,
// or dev/.local-cloud where it used to be).
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { localDataDir } from "../packages/adapters/local/src/data-dir.ts";

try {
  const ids = execFileSync("docker", ["ps", "-aq", "--filter", "label=kuriko.local=1"], { encoding: "utf8" }).split(/\s+/).filter(Boolean);
  if (ids.length) {
    execFileSync("docker", ["rm", "-f", ...ids], { stdio: "ignore" });
    console.log(`removed ${ids.length} local tool container${ids.length === 1 ? "" : "s"}`);
  }
} catch {
  // No Docker, so no containers to remove.
}
rmSync(process.env.KURIKO_LOCAL_DATA_DIR || localDataDir(fileURLToPath(new URL("../", import.meta.url))), { recursive: true, force: true });
rmSync(fileURLToPath(new URL("./.local-cloud/", import.meta.url)), { recursive: true, force: true });
