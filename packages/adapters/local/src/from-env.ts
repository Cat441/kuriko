import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setting, type Env } from "@kuriko/adapter-core";
import { localDataDir } from "./data-dir.ts";
import { createLocalAdapter, type LocalAdapter } from "./index.ts";

/** The repository checkout this package sits in (packages/adapters/local/src → the root). */
export const checkout = fileURLToPath(new URL("../../../../", import.meta.url));

/**
 * A cloud on this machine, from the gateway's settings: tools build and run with Docker, their
 * addresses on KURIKO_LOCAL_TOOLS_PORT. Kuriko stores those addresses, so the port stays put; the
 * data dir keeps them serving across restarts.
 */
export async function fromEnv(env: Env): Promise<LocalAdapter> {
  return createLocalAdapter({
    secrets: JSON.parse(await readFile(setting(env, "KURIKO_LOCAL_SECRETS_FILE"), "utf8")),
    serve: { port: Number(setting(env, "KURIKO_LOCAL_TOOLS_PORT", "4000")) },
    // Outside the repository unless set: kuriko-web's dev server would refresh pages on every write.
    dataDir: env.KURIKO_LOCAL_DATA_DIR || localDataDir(checkout),
  });
}
