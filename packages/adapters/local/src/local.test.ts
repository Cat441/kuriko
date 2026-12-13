import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFrom, runAdapterContract, sourceArchive } from "@kuriko/adapter-core";
import { createLocalAdapter, dockerAvailable } from "./index.ts";

// The local adapter is a cloud on this machine (`serve`): it builds and runs tools with Docker, so
// that's what the contract runs against. CI always has Docker; a laptop without it skips, saying why.
const hasDocker = await dockerAvailable();
if (!hasDocker && process.env.CI) throw new Error("The local adapter's contract needs Docker, and CI has no Docker daemon");

const secrets = { "connectors/warehouse": "s3cr3t" };

if (hasDocker) {
  runAdapterContract("local", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "kuriko-local-"));
    const adapter = createLocalAdapter({ secrets, serve: { port: 0 }, dataDir });
    return {
      adapter,
      secret: { ref: { id: "connectors/warehouse" }, value: "s3cr3t" },
      // Images that exist (a build's FROM pulls the first). Two names, so revisions are told apart.
      images: ["node:24-slim", "docker.io/library/node:24-slim"],
      gatewayUrl: "http://localhost:3939",
      // Local runs tools on Docker's own network, for trying Kuriko on a laptop: they can reach the internet.
      toolsReachInternet: true,
      cleanup: async () => {
        await adapter.close();
        rmSync(dataDir, { recursive: true, force: true });
      },
    };
  });

  test("a restarted local adapter on the same dataDir and port still serves its tools", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "kuriko-local-"));
    const toolId = `restart-${Math.random().toString(36).slice(2, 8)}`;
    const first = createLocalAdapter({ secrets, serve: { port: 0 }, dataDir });
    let second: ReturnType<typeof createLocalAdapter> | null = null;
    try {
      const archive = sourceArchive({
        Dockerfile: `FROM node:24-slim\nCOPY server.mjs /\nCMD ["node", "/server.mjs"]\n`,
        "server.mjs": `import { createServer } from "node:http";\ncreateServer((q, s) => s.end("still here")).listen(Number(process.env.PORT));\n`,
      });
      const up = await first.builder.createUpload(toolId);
      await fetch(up.url, { method: "PUT", headers: up.headers, body: new Uint8Array(archive) });
      let b = await first.builder.start(toolId, up.sourceId);
      while (b.state === "running") await new Promise((r) => setTimeout(r, 500)), (b = await first.builder.status(b.id));
      assert.equal(b.state, "succeeded", b.log);
      await first.builder.keep(up.sourceId);
      const rev = await first.runtime.deploy({ toolId, image: b.image! });
      const { url } = await first.runtime.promote(toolId, rev.id);
      const port = Number(new URL(url).port);
      await first.close();

      second = createLocalAdapter({ secrets, serve: { port }, dataDir });
      const s = await second.runtime.status(toolId);
      assert.equal(s?.live?.id, rev.id, "the live revision is remembered");
      assert.equal(s?.url, url, "at the same address");
      const res = await fetch(`${url}/`, { headers: await second.runtime.invokeHeaders({ method: "GET", url: `${url}/` }) });
      assert.equal(await res.text(), "still here");
      assert.deepEqual(await second.builder.source(up.sourceId), archive, "kept sources survive too");
    } finally {
      await (second ?? first).runtime.destroy(toolId);
      await second?.close();
      await first.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("a tool that never listens fails when it's opened, with its log", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "kuriko-local-"));
    const toolId = `crash-${Math.random().toString(36).slice(2, 8)}`;
    const a = createLocalAdapter({ secrets, serve: { port: 0 }, dataDir });
    try {
      const b = await buildFrom(a.builder, toolId, sourceArchive({ Dockerfile: `FROM node:24-slim\nCMD ["node", "-e", "console.error('boom: no server here'); process.exit(3)"]\n` }), 300_000);
      assert.equal(b.state, "succeeded", b.log);
      const rev = await a.runtime.deploy({ toolId, image: b.image! });
      const res = await fetch(`${rev.previewUrl}/`, { headers: await a.runtime.invokeHeaders({ method: "GET", url: `${rev.previewUrl}/` }) });
      assert.equal(res.status, 502);
      assert.match(await res.text(), /boom: no server here/);
    } finally {
      await a.runtime.destroy(toolId);
      await a.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
} else {
  test("adapter contract: local", { skip: "Docker isn't running: the local adapter builds and runs tools with it" }, () => {});
}

test("a tool's address is its tag at the start of a localhost name, and nothing else is", () => {
  const a = createLocalAdapter({ secrets, baseUrl: "http://127.0.0.1:9" }).addresses;
  assert.equal(a.isToolHost(new URL(a.origin("http://localhost:3939", "t-0a1b2c3d")).host), true);
  assert.equal(a.isToolHost("t-0A1B2C3D.localhost:3939"), true, "any case");
  for (const host of ["", "localhost:3939", "t-0a1b2c3.localhost", "t-0a1b2c3g.localhost", "x.t-0a1b2c3d.localhost", "t-0a1b2c3d-x.localhost", "t-0a1b2c3d---gw.a.run.app"])
    assert.equal(a.isToolHost(host), false, host);
});

test("without serve, builds are instant and addresses point at baseUrl (the test double)", async () => {
  const a = createLocalAdapter({ secrets, baseUrl: "http://127.0.0.1:9" });
  const b = await buildFrom(a.builder, "fake", sourceArchive({ Dockerfile: "FROM scratch\n" }));
  assert.equal(b.state, "succeeded");
  const rev = await a.runtime.deploy({ toolId: "fake", image: b.image! });
  assert.equal(rev.previewUrl, `http://127.0.0.1:9/revisions/${rev.id}`);
  assert.equal((await a.runtime.promote("fake", rev.id)).url, "http://127.0.0.1:9/tools/fake");
  assert.equal((await buildFrom(a.builder, "fake", sourceArchive({ "index.js": "" }))).state, "failed");
});

