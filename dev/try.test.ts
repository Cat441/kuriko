// `npm run try` starts kuriko-web and the gateway with node directly, not through `npm run`, so that
// stopping it stops them (#127). It copies their "dev" scripts to do that: change both together.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { killProcessTree } from "./kill-tree.ts";

const dev = (app: string) => (JSON.parse(readFileSync(new URL(`../apps/${app}/package.json`, import.meta.url), "utf8")) as { scripts: { dev: string } }).scripts.dev;

test("try.ts runs the same commands as the apps' dev scripts", () => {
  assert.equal(dev("web"), "next dev --port 3000", "apps/web's dev script changed: change run(\"web\", ...) in dev/try.ts to match");
  assert.equal(dev("gateway"), "node --watch --env-file-if-exists=.env src/main.ts", "apps/gateway's dev script changed: change run(\"gateway\", ...) in dev/try.ts to match");
});

test("killProcessTree uses taskkill on win32 and falls back to SIGTERM on other platforms or failures", () => {
  const calls: string[] = [];
  killProcessTree({ pid: 4321, kill: () => { calls.push("kill"); return true; } }, "win32", (pid) => {
    calls.push(`taskkill:${pid}`);
  });
  assert.deepEqual(calls, ["taskkill:4321"]);

  calls.length = 0;
  killProcessTree({ pid: 4321, kill: (sig) => { calls.push(`kill:${sig}`); return true; } }, "linux");
  assert.deepEqual(calls, ["kill:SIGTERM"]);

  calls.length = 0;
  killProcessTree(
    { pid: 4321, kill: (sig) => { calls.push(`kill:${sig}`); return true; } },
    "win32",
    () => { throw new Error("already exited"); },
  );
  assert.deepEqual(calls, ["kill:SIGTERM"]);
});
