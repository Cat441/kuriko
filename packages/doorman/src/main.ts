// The doorman's container: settings from the runtime, then listen. See doorman.ts.
import { createDoorman } from "./doorman.ts";

const env = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} isn't set`);
  return v;
};
const upstream = process.env.KURIKO_DOORMAN_UPSTREAM_PORT;
const server = createDoorman({
  toolId: env("KURIKO_DOORMAN_TOOL"),
  keys: JSON.parse(env("KURIKO_DOORMAN_KEYS")),
  ...(upstream ? { upstreamPort: Number(upstream) } : {}),
});
server.listen(Number(process.env.PORT || 8080));
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => server.close(() => process.exit(0)));
