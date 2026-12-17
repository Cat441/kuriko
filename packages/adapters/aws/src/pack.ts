/*
 * Turns a tool's built image into a zip that Lambda Web Functions can run: the files the tool's own
 * layers add on top of its base image, plus a small launcher. Runs in the build (inside a node:24
 * container with no network), as `node pack.ts base <Dockerfile>` and
 * `node pack.ts pack <image.tar> <base.json> <out.zip>`, so it uses nothing but Node's own modules.
 *
 * Web Functions run Node.js from a zip, not container images, so a tool's server must be Node: the
 * image's command must be `node <script> [args]` (#262). The base image's own files (Node itself, the
 * OS) aren't carried over: the Web Functions runtime has its own.
 */
import { closeSync, openSync, readFileSync, readSync, writeFileSync, fstatSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync, gunzipSync } from "node:zlib";

/** Most a tool's own files may add up to, unpacked. */
export const MAX_FILES_BYTES = 250 * 1024 * 1024;
/** Where the launcher sits in the zip; the runtime points AWS_LAMBDA_NODEJS_ENTRYPOINT at it. */
export const LAUNCHER = ".kuriko/launch.mjs";
export const MANIFEST = ".kuriko/tool.json";

export class PackError extends Error {
  override name = "PackError";
}

// --- The Dockerfile's base -------------------------------------------------------------------

/**
 * The image the final stage starts from, following stages named in FROM back to an outside image.
 * ARGs before the first FROM are filled in from their defaults. Layers after this image's are the tool's.
 */
export function dockerfileBase(dockerfile: string) {
  const lines = dockerfile.replace(/\\\r?\n/g, " ").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const args = new Map<string, string>();
  const stages: { name: string | null; from: string }[] = [];
  for (const line of lines) {
    const m = /^(\w+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const [instr, rest] = [m[1]!.toUpperCase(), m[2]!];
    if (instr === "ARG" && stages.length === 0) {
      const a = /^([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$/.exec(rest.trim());
      if (a) args.set(a[1]!, (a[2] ?? "").replace(/^["']|["']$/g, ""));
    } else if (instr === "FROM") {
      const parts = rest.split(/\s+/).filter((p) => !p.startsWith("--"));
      const from = parts[0]!.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (_, n: string) => {
        if (!args.has(n) || !args.get(n)) throw new PackError(`The Dockerfile's FROM uses \${${n}}, which has no default`);
        return args.get(n)!;
      });
      const name = parts[1]?.toUpperCase() === "AS" ? (parts[2] ?? "").toLowerCase() : null;
      stages.push({ name, from });
    }
  }
  if (!stages.length) throw new PackError("The Dockerfile has no FROM");
  let from = stages.at(-1)!.from;
  for (let hops = 0; hops < stages.length; hops++) {
    const named = stages.find((s) => s.name === from.toLowerCase());
    if (!named) break;
    from = named.from;
  }
  if (from.toLowerCase() === "scratch") throw new PackError("The image starts FROM scratch: on AWS a tool's server must be Node (#262)");
  return from;
}

// --- Tar ---------------------------------------------------------------------------------------

export interface TarEntry {
  name: string;
  /** "0" file, "1" hard link, "2" symlink, "5" directory; others are skipped. */
  type: string;
  size: number;
  mode: number;
  linkname: string;
  /** Where the entry's data starts in the archive. */
  offset: number;
}

const field = (b: Buffer, start: number, len: number) => {
  const s = b.subarray(start, start + len);
  const end = s.indexOf(0);
  return s.subarray(0, end === -1 ? len : end).toString("utf8");
};
const octal = (b: Buffer, start: number, len: number) => {
  // GNU base-256 for big numbers: high bit set.
  if (b[start]! & 0x80) {
    let n = 0;
    for (let i = start + 1; i < start + len; i++) n = n * 256 + b[i]!;
    return n;
  }
  return parseInt(field(b, start, len).trim() || "0", 8);
};

/** Reads a tar's entries through `read(position, length)`, handling ustar prefixes, GNU long names and pax headers. */
export function* tarEntries(read: (pos: number, len: number) => Buffer, total: number): Generator<TarEntry> {
  let pos = 0;
  let longName: string | null = null;
  let longLink: string | null = null;
  let pax: Record<string, string> = {};
  while (pos + 512 <= total) {
    const h = read(pos, 512);
    if (h.every((x) => x === 0)) return;
    const type = String.fromCharCode(h[156]!) || "0";
    const size = octal(h, 124, 12);
    const data = pos + 512;
    const next = data + Math.ceil(size / 512) * 512;
    if (type === "L" || type === "K") {
      const v = read(data, size).toString("utf8").replace(/\0+$/, "");
      if (type === "L") longName = v;
      else longLink = v;
    } else if (type === "x") {
      pax = {};
      const text = read(data, size).toString("utf8");
      for (let i = 0; i < text.length; ) {
        const sp = text.indexOf(" ", i);
        const len = parseInt(text.slice(i, sp), 10);
        if (!(len > 0)) break;
        const rec = text.slice(sp + 1, i + len - 1);
        const eq = rec.indexOf("=");
        pax[rec.slice(0, eq)] = rec.slice(eq + 1);
        i += len;
      }
    } else if (type === "g") {
      // global pax header: nothing Kuriko needs
    } else {
      const prefix = h.subarray(257, 263).toString("latin1").startsWith("ustar") ? field(h, 345, 155) : "";
      const name = pax.path ?? longName ?? (prefix ? `${prefix}/${field(h, 0, 100)}` : field(h, 0, 100));
      const realSize = pax.size ? Number(pax.size) : size;
      yield { name, type: type === "\0" ? "0" : type, size: realSize, mode: octal(h, 100, 8), linkname: pax.linkpath ?? longLink ?? field(h, 157, 100), offset: data };
      longName = longLink = null;
      pax = {};
      pos = data + Math.ceil(realSize / 512) * 512;
      continue;
    }
    pos = next;
  }
}

const fromBuffer = (b: Buffer) => (pos: number, len: number) => b.subarray(pos, pos + len);

// --- Layers ------------------------------------------------------------------------------------

export interface FileEntry {
  kind: "file" | "symlink";
  mode: number;
  data: Buffer;
}

/** A path inside the image, as a relative path with no "." or ".." parts; null if it would leave the root. */
export function cleanPath(name: string): string | null {
  const parts: string[] = [];
  for (const p of name.split("/")) {
    if (p === "" || p === ".") continue;
    if (p === "..") return null;
    parts.push(p);
  }
  return parts.join("/");
}

/**
 * Applies layers in order, as Docker does: later files replace earlier ones, ".wh.<name>" deletes
 * <name> (and everything under it), and ".wh..wh..opq" empties its directory of earlier layers' files.
 */
export function applyLayers(layers: Buffer[]) {
  const files = new Map<string, FileEntry>();
  const removeUnder = (dir: string) => {
    for (const k of [...files.keys()]) if (dir === "" || k === dir || k.startsWith(`${dir}/`)) files.delete(k);
  };
  for (const raw of layers) {
    const layer = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw;
    const entries = [...tarEntries(fromBuffer(layer), layer.length)];
    // Whiteouts apply to earlier layers only, so take them first.
    for (const e of entries) {
      const path = cleanPath(e.name);
      if (path === null) continue;
      const slash = path.lastIndexOf("/");
      const [dir, base] = slash === -1 ? ["", path] : [path.slice(0, slash), path.slice(slash + 1)];
      if (base === ".wh..wh..opq") removeUnder(dir);
      else if (base.startsWith(".wh.")) removeUnder(dir ? `${dir}/${base.slice(4)}` : base.slice(4));
    }
    for (const e of entries) {
      const path = cleanPath(e.name);
      if (!path || path.split("/").at(-1)!.startsWith(".wh.")) continue;
      if (e.type === "0" || e.type === "7") files.set(path, { kind: "file", mode: e.mode, data: Buffer.from(layer.subarray(e.offset, e.offset + e.size)) });
      else if (e.type === "2") files.set(path, { kind: "symlink", mode: 0o777, data: Buffer.from(e.linkname) });
      else if (e.type === "1") {
        const target = cleanPath(e.linkname);
        const t = target === null ? undefined : files.get(target);
        if (t) files.set(path, { ...t });
      } else if (e.type === "5") {
        // directories are implied by the files in them
      }
    }
  }
  return files;
}

// --- The command -------------------------------------------------------------------------------

/**
 * The script the image runs and its arguments, from ENTRYPOINT and CMD. Node's official images start
 * with docker-entrypoint.sh, which just runs its arguments (with node in front if they look like
 * options), so it's looked through. Anything but `node [script [args]]` is refused.
 */
export function nodeCommand(entrypoint: string[] | null | undefined, cmd: string[] | null | undefined) {
  let argv = [...(entrypoint ?? []), ...(cmd ?? [])];
  if (argv.length >= 3 && /^\/bin\/(ba)?sh$/.test(argv[0]!) && argv[1] === "-c") argv = argv.slice(2).join(" ").trim().split(/\s+/);
  if (/(^|\/)docker-entrypoint\.sh$/.test(argv[0] ?? "")) argv = argv.slice(1);
  if (argv[0]?.startsWith("-")) argv = ["node", ...argv];
  if (!argv.length || !/(^|\/)node$/.test(argv[0]!))
    throw new PackError(`On AWS a tool's server must be Node, started as CMD ["node", "<script>"]; this image runs: ${JSON.stringify(argv)} (#262)`);
  const rest = argv.slice(1);
  if (rest[0]?.startsWith("-")) throw new PackError(`On AWS, options to node before the script aren't supported yet: ${JSON.stringify(rest)}`);
  return { script: rest[0] ?? null, args: rest.slice(1) };
}

// --- Zip ---------------------------------------------------------------------------------------

/** A zip (deflated, with Unix modes and symlinks), small enough for Lambda: no zip64. */
export function zip(files: Map<string, FileEntry>) {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const names = [...files.keys()].sort();
  for (const name of names) {
    const f = files.get(name)!;
    const nameBuf = Buffer.from(name, "utf8");
    const compressed = f.kind === "file" ? deflateRawSync(f.data) : f.data;
    const method = f.kind === "file" ? 8 : 0;
    const crc = crc32(f.data);
    const mode = (f.kind === "symlink" ? 0o120000 : 0o100000) | (f.mode & 0o777 || 0o644);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6); // UTF-8 names
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10); // time and date fixed (1980-01-01), so the same files make the same zip
    lh.writeUInt16LE(0x21, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compressed.length, 18);
    lh.writeUInt32LE(f.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE((3 << 8) | 20, 4); // made by Unix
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0x21, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(compressed.length, 20);
    ch.writeUInt32LE(f.data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE((mode << 16) >>> 0, 38);
    ch.writeUInt32LE(offset, 42);
    local.push(lh, nameBuf, compressed);
    central.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + compressed.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  if (offset > 0xffffffff || names.length > 0xffff) throw new PackError("The tool's files are too many or too big for one zip");
  return Buffer.concat([...local, cd, end]);
}

// --- The launcher ------------------------------------------------------------------------------

/**
 * Runs in the Web Function: tells the tool where to listen (Kuriko's tools listen on PORT; the runtime
 * gives host:port in AWS_LAMBDA_HTTP_ENDPOINT), sets the image's own environment and working directory,
 * then runs the tool's script as `node <script>` would.
 */
export const LAUNCHER_JS = `// Added by Kuriko: starts this tool as its image's command did.
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const tool = JSON.parse(readFileSync(join(root, ".kuriko", "tool.json"), "utf8"));
for (const [k, v] of Object.entries(tool.env)) if (process.env[k] === undefined) process.env[k] = v;
// Lambda hands the tool its role's credentials. The role can only write logs, so the tool has no use
// for them, and libraries that pick them up by themselves shouldn't. (They're still in /proc/self/environ:
// what keeps the tool harmless is the role, not this.)
for (const k of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"]) delete process.env[k];
const endpoint = process.env.AWS_LAMBDA_HTTP_ENDPOINT ?? "";
process.env.PORT = endpoint.slice(endpoint.lastIndexOf(":") + 1) || process.env.PORT || "8080";
const inRoot = (p) => (isAbsolute(p) ? join(root, p) : resolve(cwd, p));
const cwd = join(root, tool.workdir);
process.chdir(cwd);
if (!tool.script) {
  console.error("Kuriko: this tool's image runs node with no script, so there's no server to start. Give its Dockerfile CMD [\\"node\\", \\"<script>\\"].");
  process.exit(1);
}
const script = inRoot(tool.script);
process.argv = [process.argv[0], script, ...tool.args];
await import(pathToFileURL(script).href);
`;

// --- The whole image ---------------------------------------------------------------------------

interface ImageConfig {
  config?: { Cmd?: string[] | null; Entrypoint?: string[] | null; WorkingDir?: string; Env?: string[] | null };
  rootfs?: { diff_ids?: string[] };
}
interface BaseInspect {
  RootFS?: { Layers?: string[] };
  Config?: { Env?: string[] | null };
}

/**
 * Packs `docker save`'s output: the layers after the base image's (checked by their diff ids),
 * with the image's command, working directory and the environment it adds to its base's.
 */
export function packImage(read: (pos: number, len: number) => Buffer, total: number, base: BaseInspect) {
  const index = new Map<string, TarEntry>();
  for (const e of tarEntries(read, total)) index.set(cleanPath(e.name) ?? "", e);
  const file = (name: string) => {
    const e = index.get(cleanPath(name) ?? "");
    if (!e) throw new PackError(`The saved image has no ${name}`);
    return Buffer.from(read(e.offset, e.size));
  };
  const [manifest] = JSON.parse(file("manifest.json").toString("utf8")) as { Config: string; Layers: string[] }[];
  if (!manifest) throw new PackError("The saved image has no manifest");
  const config = JSON.parse(file(manifest.Config).toString("utf8")) as ImageConfig;
  const ids = config.rootfs?.diff_ids ?? [];
  const baseIds = base.RootFS?.Layers ?? [];
  if (ids.length !== manifest.Layers.length || baseIds.some((id, i) => ids[i] !== id))
    throw new PackError("The built image doesn't start with its base image's layers, so its own files can't be told apart");
  const own = manifest.Layers.slice(baseIds.length).map(file);
  const files = applyLayers(own);
  let bytes = 0;
  for (const f of files.values()) bytes += f.data.length;
  if (bytes > MAX_FILES_BYTES) throw new PackError(`The tool's own files come to ${Math.round(bytes / 1048576)} MB; on AWS the most is ${MAX_FILES_BYTES / 1048576} MB`);
  for (const p of files.keys()) if (p === ".kuriko" || p.startsWith(".kuriko/")) throw new PackError("The image has files under /.kuriko, which Kuriko keeps for itself");

  const c = config.config ?? {};
  const { script, args } = nodeCommand(c.Entrypoint, c.Cmd);
  const baseEnv = new Set(base.Config?.Env ?? []);
  const env = Object.fromEntries(
    (c.Env ?? [])
      .filter((e) => !baseEnv.has(e))
      .map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)] as const)
      .filter(([k]) => k && k !== "PATH" && k !== "PORT"),
  );
  const workdir = cleanPath(c.WorkingDir || "/") ?? "";
  files.set(MANIFEST, { kind: "file", mode: 0o644, data: Buffer.from(JSON.stringify({ workdir, script, args, env }, null, 2)) });
  files.set(LAUNCHER, { kind: "file", mode: 0o644, data: Buffer.from(LAUNCHER_JS) });
  return zip(files);
}

// --- Run in the build --------------------------------------------------------------------------

function main(argv: string[]) {
  const [what, ...rest] = argv;
  if (what === "base") {
    process.stdout.write(`${dockerfileBase(readFileSync(rest[0]!, "utf8"))}\n`);
  } else if (what === "pack") {
    const [image, baseJson, out] = rest as [string, string, string];
    const fd = openSync(image, "r");
    try {
      const read = (pos: number, len: number) => {
        const b = Buffer.alloc(len);
        readSync(fd, b, 0, len, pos);
        return b;
      };
      const base = JSON.parse(readFileSync(baseJson, "utf8")) as BaseInspect | BaseInspect[];
      writeFileSync(out, packImage(read, fstatSync(fd).size, Array.isArray(base) ? base[0]! : base));
    } finally {
      closeSync(fd);
    }
  } else throw new Error("usage: pack.ts base <Dockerfile> | pack <image.tar> <base.json> <out.zip>");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof PackError ? `KURIKO: ${e.message}` : e);
    process.exit(1);
  }
}
