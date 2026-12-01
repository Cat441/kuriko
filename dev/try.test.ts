// `npm run try` starts kuriko-web and the gateway with node directly, not through `npm run`, so that
// stopping it stops them (#127). It copies their "dev" scripts to do that: change both together.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const dev = (app: string) => (JSON.parse(readFileSync(new URL(`../apps/${app}/package.json`, import.meta.url), "utf8")) as { scripts: { dev: string } }).scripts.dev;

test("try.ts runs the same commands as the apps' dev scripts", () => {
  assert.equal(dev("web"), "next dev --port 3000", "apps/web's dev script changed: change run(\"web\", ...) in dev/try.ts to match");
  assert.equal(dev("gateway"), "node --watch --env-file-if-exists=.env src/main.ts", "apps/gateway's dev script changed: change run(\"gateway\", ...) in dev/try.ts to match");
});
