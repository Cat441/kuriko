import type { CloudAdapter } from "./types.ts";

/** Settings as the process has them (process.env), passed in so a cloud's setup can be tested without one. */
export type Env = Readonly<Record<string, string | undefined>>;

/**
 * What each cloud's package exports as `fromEnv`: it reads that cloud's own settings and builds its
 * adapter. The gateway only picks which cloud by KURIKO_CLOUD; it never reads another cloud's settings.
 */
export type AdapterFromEnv = (env: Env) => CloudAdapter | Promise<CloudAdapter>;

/**
 * A setting the cloud can't run without, so every cloud's missing setting reads the same. Set but empty
 * counts as set (KURIKO_TOOL_ADDRESS_TAGS is empty on an install with no address list), as it always has.
 */
export function setting(env: Env, name: string, fallback?: string): string {
  const v = env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing required env var ${name}`);
  return v;
}
