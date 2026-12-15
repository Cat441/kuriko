import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { LAUNCHER, MANIFEST, PackError, applyLayers, dockerfileBase, nodeCommand, packImage, tarEntries, zip } from "./pack.ts";

type TarFile = { name: string; data?: string | Buffer; type?: "0" | "2" | "1" | "5"; link?: string; mode?: number };

/** A ustar archive, as Docker writes layers (long names through a pax header). */
function tar(files: TarFile[]) {
  const blocks: Buffer[] = [];
  const header = (name: string, size: number, type: string, link = "", mode = 0o644) => {
    const h = Buffer.alloc(512);
    h.write(name.slice(0, 100), 0, "utf8");
    h.write(mode.toString(8).padStart(7, "0"), 100);
    h.write("0000000", 108);
    h.write("0000000", 116);
    h.write(size.toString(8).padStart(11, "0"), 124);
    h.write("00000000000", 136);
    h.write(type, 156);
    h.write(link, 157);
    h.write("ustar\0", 257);
    h.write("00", 263);
    h.fill(" ", 148, 156);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    return h;
  };
  const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
  for (const f of files) {
    const data = Buffer.from(f.data ?? "");
    if (Buffer.byteLength(f.name) > 100) {
      const rec = (s: string) => {
        let len = s.length + 3;
        while (`${len} ${s}\n`.length !== len) len = `${len} ${s}\n`.length;
        return `${len} ${s}\n`;
      };
      const pax = Buffer.from(rec(`path=${f.name}`));
      blocks.push(header("PaxHeader", pax.length, "x"), pad(pax));
    }
    blocks.push(header(f.name, f.type && f.type !== "0" ? 0 : data.length, f.type ?? "0", f.link ?? "", f.mode));
    if (!f.type || f.type === "0") blocks.push(pad(data));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

const read = (b: Buffer) => (pos: number, len: number) => b.subarray(pos, pos + len);
const sha = (b: Buffer) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

/** `docker save`'s output (OCI layout with a manifest.json), from layer tars. */
function savedImage(layers: Buffer[], config: object) {
  const configBuf = Buffer.from(JSON.stringify(config));
  const blob = (b: Buffer) => `blobs/sha256/${createHash("sha256").update(b).digest("hex")}`;
  return tar([
    { name: "manifest.json", data: JSON.stringify([{ Config: blob(configBuf), RepoTags: ["tool:latest"], Layers: layers.map(blob) }]) },
    { name: blob(configBuf), data: configBuf },
    ...layers.map((l) => ({ name: blob(l), data: l })),
  ]);
}

function unzipTo(z: Buffer) {
  const dir = mkdtempSync(join(tmpdir(), "kuriko-pack-"));
  writeFileSync(join(dir, "tool.zip"), z);
  execFileSync("unzip", ["-q", "tool.zip", "-d", "out"], { cwd: dir });
  return { dir, out: join(dir, "out") };
}

describe("aws pack: the Dockerfile's base", () => {
  test("is the final stage's image, through named stages and ARG defaults", () => {
    assert.equal(dockerfileBase("FROM node:24-slim\nCOPY . .\n"), "node:24-slim");
    assert.equal(dockerfileBase("# Added by Kuriko\nFROM node:24-slim\nWORKDIR /app\n"), "node:24-slim");
    assert.equal(dockerfileBase("ARG V=24\nFROM node:${V}-slim AS build\nRUN npm ci\nFROM build AS run\nCMD [\"node\",\"x\"]\n"), "node:24-slim");
    assert.equal(dockerfileBase("FROM --platform=$BUILDPLATFORM node:24 AS b\nFROM public.ecr.aws/docker/library/node:24-slim\nCOPY --from=b /a /a\n"), "public.ecr.aws/docker/library/node:24-slim");
    assert.equal(dockerfileBase("from node:24 \\\n  as base\nfrom base\n"), "node:24");
  });

  test("refuses what can't be told", () => {
    assert.throws(() => dockerfileBase("RUN true\n"), PackError);
    assert.throws(() => dockerfileBase("ARG V\nFROM node:${V}\n"), /no default/);
    assert.throws(() => dockerfileBase("FROM scratch\nCOPY x /\n"), /must be Node/);
  });
});

describe("aws pack: layers", () => {
  test("later layers replace and delete earlier files, and opaque directories start empty", () => {
    const files = applyLayers([
      tar([{ name: "app/a.js", data: "a1" }, { name: "app/b.js", data: "b" }, { name: "app/lib/x.js", data: "x" }, { name: "keep/k", data: "k" }]),
      gzipSync(tar([{ name: "app/a.js", data: "a2" }, { name: "app/.wh.b.js" }, { name: "keep/.wh..wh..opq" }, { name: "keep/new", data: "n" }])),
      tar([{ name: "app/.wh.lib" }, { name: "app/link", type: "2", link: "a.js" }, { name: "app/hard", type: "1", link: "app/a.js" }]),
    ]);
    assert.deepEqual([...files.keys()].sort(), ["app/a.js", "app/hard", "app/link", "keep/new"]);
    assert.equal(files.get("app/a.js")!.data.toString(), "a2");
    assert.equal(files.get("app/hard")!.data.toString(), "a2");
    assert.deepEqual(files.get("app/link"), { kind: "symlink", mode: 0o777, data: Buffer.from("a.js") });
  });

  test("names that would leave the root are dropped; long names come through pax headers", () => {
    const long = `app/${"d/".repeat(60)}deep.js`;
    const files = applyLayers([tar([{ name: "../../etc/evil", data: "x" }, { name: "app/../../up", data: "x" }, { name: "./app/ok.js", data: "ok" }, { name: long, data: "deep" }])]);
    assert.deepEqual([...files.keys()].sort(), ["app/ok.js", long.replace(/\/$/, "")].sort());
    assert.equal([...tarEntries(read(tar([{ name: long, data: "deep" }])), 1 << 20)][0]!.name, long);
  });
});

describe("aws pack: the command", () => {
  test("is node and a script, through node's own entrypoint and the shell form", () => {
    assert.deepEqual(nodeCommand(["docker-entrypoint.sh"], ["node", "/server.mjs"]), { script: "/server.mjs", args: [] });
    assert.deepEqual(nodeCommand(null, ["node", "kuriko-static-server.mjs"]), { script: "kuriko-static-server.mjs", args: [] });
    assert.deepEqual(nodeCommand(["node"], ["dist/main.js", "--port-from-env"]), { script: "dist/main.js", args: ["--port-from-env"] });
    assert.deepEqual(nodeCommand(null, ["/bin/sh", "-c", "node server.js"]), { script: "server.js", args: [] });
    assert.deepEqual(nodeCommand(["docker-entrypoint.sh"], ["node"]), { script: null, args: [] });
    assert.deepEqual(nodeCommand(["/usr/local/bin/docker-entrypoint.sh"], ["/usr/local/bin/node", "s.js"]), { script: "s.js", args: [] });
  });

  test("anything else is refused, saying why", () => {
    assert.throws(() => nodeCommand(null, ["python3", "app.py"]), /must be Node.*#262/);
    assert.throws(() => nodeCommand(null, ["npm", "start"]), /must be Node/);
    assert.throws(() => nodeCommand(null, null), /must be Node/);
    assert.throws(() => nodeCommand(null, ["node", "--enable-source-maps", "s.js"]), /options to node/);
  });
});

describe("aws pack: the zip", () => {
  test("opens with unzip, with modes and symlinks, and the same files always make the same zip", () => {
    const files = applyLayers([tar([{ name: "app/run.sh", data: "#!/bin/sh\n", mode: 0o755 }, { name: "app/a.txt", data: "hello" }, { name: "app/l", type: "2", link: "a.txt" }])]);
    const z = zip(files);
    assert.deepEqual(zip(applyLayers([tar([{ name: "app/run.sh", data: "#!/bin/sh\n", mode: 0o755 }, { name: "app/a.txt", data: "hello" }, { name: "app/l", type: "2", link: "a.txt" }])])), z);
    const { dir, out } = unzipTo(z);
    try {
      assert.equal(readFileSync(join(out, "app/a.txt"), "utf8"), "hello");
      assert.equal(readFileSync(join(out, "app/l"), "utf8"), "hello", "the symlink follows");
      assert.match(execFileSync("ls", ["-l", join(out, "app/run.sh")], { encoding: "utf8" }), /^-rwxr-xr-x/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("aws pack: a whole image", () => {
  const baseLayer = tar([{ name: "usr/local/bin/node", data: "the base's node" }, { name: "etc/os-release", data: "debian" }]);
  const server = `import { createServer } from "node:http";
createServer((req, res) => res.end(JSON.stringify({ path: req.url, cwd: process.cwd(), greeting: process.env.GREETING, tool: process.env.KURIKO_TOOL_ID, argv: process.argv.slice(2), aws: Object.keys(process.env).filter((k) => k.startsWith("AWS_")).sort() })))
  .listen(Number(process.env.PORT));
`;
  const toolLayers = [tar([{ name: "app/server.mjs", data: server }, { name: "app/data.json", data: "{}" }]), tar([{ name: "app/.wh.data.json" }])];
  const base = { RootFS: { Layers: [sha(baseLayer)] }, Config: { Env: ["PATH=/usr/local/bin:/usr/bin", "NODE_VERSION=24.1.0"] } };
  const config = (over: object = {}) => ({
    rootfs: { type: "layers", diff_ids: [baseLayer, ...toolLayers].map(sha) },
    config: { Entrypoint: ["docker-entrypoint.sh"], Cmd: ["node", "server.mjs", "--hello"], WorkingDir: "/app", Env: ["PATH=/usr/local/bin:/usr/bin", "NODE_VERSION=24.1.0", "GREETING=hi"], ...over },
  });

  test("keeps only the tool's own files, with a manifest and launcher", () => {
    const image = savedImage([baseLayer, ...toolLayers], config());
    const { dir, out } = unzipTo(packImage(read(image), image.length, base));
    try {
      assert.deepEqual(execFileSync("find", [".", "-type", "f"], { cwd: out, encoding: "utf8" }).trim().split("\n").sort(), ["./.kuriko/launch.mjs", "./.kuriko/tool.json", "./app/server.mjs"]);
      assert.deepEqual(JSON.parse(readFileSync(join(out, MANIFEST), "utf8")), { workdir: "app", script: "server.mjs", args: ["--hello"], env: { GREETING: "hi" } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the launcher starts the tool where the Web Function says to listen", async () => {
    const image = savedImage([baseLayer, ...toolLayers], config());
    const { dir, out } = unzipTo(packImage(read(image), image.length, base));
    const port = 20000 + Math.floor(Math.random() * 20000);
    const child = spawn(process.execPath, [join(out, LAUNCHER)], { env: { AWS_LAMBDA_HTTP_ENDPOINT: `127.0.0.1:${port}`, KURIKO_TOOL_ID: "crm", PATH: process.env.PATH, AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "s", AWS_SESSION_TOKEN: "t", AWS_REGION: "eu-west-2" }, stdio: "inherit" });
    try {
      let answer: Record<string, unknown> | null = null;
      for (let i = 0; i < 50 && !answer; i++) {
        answer = await fetch(`http://127.0.0.1:${port}/t/crm/x?y=1`).then((r) => r.json() as Promise<Record<string, unknown>>, () => null);
        if (!answer) await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(answer, "the tool answered");
      assert.equal(answer.path, "/t/crm/x?y=1");
      assert.equal(answer.greeting, "hi", "the image's own environment");
      assert.equal(answer.tool, "crm", "the revision's environment wins");
      assert.deepEqual(answer.argv, ["--hello"]);
      assert.deepEqual(answer.aws, ["AWS_LAMBDA_HTTP_ENDPOINT", "AWS_REGION"], "the role's credentials aren't left in process.env");
      assert.equal(answer.cwd, realpathSync(join(out, "app")));
    } finally {
      child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses an image that doesn't build on its base, runs something else, or uses Kuriko's folder", () => {
    const other = { ...base, RootFS: { Layers: [sha(tar([{ name: "x", data: "y" }]))] } };
    const image = savedImage([baseLayer, ...toolLayers], config());
    assert.throws(() => packImage(read(image), image.length, other), /doesn't start with its base/);
    const py = savedImage([baseLayer, ...toolLayers], config({ Entrypoint: null, Cmd: ["python3", "app.py"] }));
    assert.throws(() => packImage(read(py), py.length, base), /must be Node/);
    const sneaky = [tar([{ name: ".kuriko/launch.mjs", data: "evil" }])];
    const s = savedImage([baseLayer, ...sneaky], { ...config(), rootfs: { diff_ids: [baseLayer, ...sneaky].map(sha) } });
    assert.throws(() => packImage(read(s), s.length, base), /Kuriko keeps for itself/);
  });

  test("runs as the build runs it", () => {
    const dir = mkdtempSync(join(tmpdir(), "kuriko-pack-cli-"));
    try {
      writeFileSync(join(dir, "Dockerfile"), "FROM node:24-slim\nWORKDIR /app\nCOPY . .\n");
      assert.equal(execFileSync(process.execPath, [new URL("./pack.ts", import.meta.url).pathname, "base", join(dir, "Dockerfile")], { encoding: "utf8" }), "node:24-slim\n");
      writeFileSync(join(dir, "image.tar"), savedImage([baseLayer, ...toolLayers], config()));
      writeFileSync(join(dir, "base.json"), JSON.stringify([base]));
      execFileSync(process.execPath, [new URL("./pack.ts", import.meta.url).pathname, "pack", join(dir, "image.tar"), join(dir, "base.json"), join(dir, "out.zip")]);
      assert.match(execFileSync("unzip", ["-l", join(dir, "out.zip")], { encoding: "utf8" }), /app\/server\.mjs/);
      writeFileSync(join(dir, "Dockerfile"), "FROM python:3\n");
      const py = savedImage([baseLayer, ...toolLayers], config({ Entrypoint: null, Cmd: ["python3", "app.py"] }));
      writeFileSync(join(dir, "image.tar"), py);
      assert.throws(
        () => execFileSync(process.execPath, [new URL("./pack.ts", import.meta.url).pathname, "pack", join(dir, "image.tar"), join(dir, "base.json"), join(dir, "out.zip")], { stdio: "pipe" }),
        (e: Error & { stderr?: Buffer }) => /^KURIKO: On AWS a tool's server must be Node/m.test(String(e.stderr)),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
