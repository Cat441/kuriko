import type { AdapterFromEnv, CloudAdapter, Env } from "@kuriko/adapter-core";

/**
 * Every cloud the gateway can run on, by KURIKO_CLOUD. Each package reads its own settings (its
 * `fromEnv`), and is only imported when chosen: a gateway on one cloud never loads another's SDK.
 * A new cloud is one line here.
 */
const CLOUDS: Record<string, () => Promise<{ fromEnv: AdapterFromEnv }>> = {
  local: () => import("@kuriko/adapter-local"),
  gcp: () => import("@kuriko/adapter-gcp"),
  azure: () => import("@kuriko/adapter-azure"),
  aws: () => import("@kuriko/adapter-aws"),
};

export async function cloudAdapter(cloud: string, env: Env): Promise<CloudAdapter> {
  const load = Object.hasOwn(CLOUDS, cloud) ? CLOUDS[cloud] : undefined;
  if (!load) throw new Error(`KURIKO_CLOUD=${cloud} isn't supported (${Object.keys(CLOUDS).join(", ")})`);
  return (await load()).fromEnv(env);
}
