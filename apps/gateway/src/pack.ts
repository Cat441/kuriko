// Turning files Claude hands over in a tool call into the source archive a build expects (a
// .tar.gz of the tool's folder), so deploying needs no shell, folder or network access on Claude's
// side. A tool that's only pages gets a small server and Dockerfile added.
import { gunzipSync, gzipSync } from "node:zlib";

export interface SourceFile {
  path: string;
  content: Buffer;
}

export const MAX_FILES = 200;
export const MAX_SOURCE_BYTES = 3_000_000;
/** The most a source archive may unpack to. Generous next to MAX_SOURCE_BYTES, finite unlike gzip's ratio. */
export const MAX_UNPACKED_BYTES = 64_000_000;
const PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._\-/ ]{1,200}$/;

export class PackError extends Error {
  override name = "PackError";
}

/**
 * .env files and folders, at any depth: what deploy_tool's upload leaves out (`--exclude='.env*'`).
 * They hold local secrets, and tools never need any (data comes through kuriko.data()).
 */
export const isSecretsFile = (path: string) => /(^|\/)\.env[^/]*(\/|$)/.test(path);

/** Checks paths and sizes, and adds what a pages-only tool needs to run. */
export function prepare(files: SourceFile[]): SourceFile[] {
  if (!files.length) throw new PackError("No files to deploy.");
  if (files.length > MAX_FILES) throw new PackError(`At most ${MAX_FILES} files per deploy.`);
  const seen = new Set<string>();
  let total = 0;
  for (const f of files) {
    const path = f.path.replace(/^\.\//, "");
    if (!PATH.test(path) || path.endsWith("/")) throw new PackError(`"${f.path}" isn't a valid file path (relative, no "..").`);
    if (isSecretsFile(path))
      throw new PackError(`"${path}" is a .env file, which holds secrets; leave it out. Tools need no keys or passwords: data comes through kuriko.data().`);
    if (seen.has(path)) throw new PackError(`"${path}" is listed twice.`);
    seen.add(path);
    f.path = path;
    total += f.content.length;
  }
  if (total > MAX_SOURCE_BYTES) throw new PackError(`The files add up to ${Math.round(total / 1e5) / 10} MB; the limit is ${MAX_SOURCE_BYTES / 1e6} MB. Leave out data and build output.`);
  if (seen.has("Dockerfile")) return files;
  if (!seen.has("index.html")) throw new PackError("Give either a Dockerfile (for a tool with its own server) or an index.html (for a tool that's just pages).");
  return [...files, { path: STATIC_SERVER, content: Buffer.from(STATIC_SERVER_JS) }, { path: "Dockerfile", content: Buffer.from(STATIC_DOCKERFILE) }];
}

/** A gzipped ustar archive of the files, as `tar -czf - .` in the folder would make. */
export function tarGz(files: SourceFile[]): Buffer {
  const blocks: Buffer[] = [];
  const mtime = Math.floor(Date.now() / 1000);
  for (const f of files) {
    const header = Buffer.alloc(512);
    let name = f.path;
    let prefix = "";
    if (Buffer.byteLength(name) > 100) {
      const cut = name.lastIndexOf("/", name.length - 1);
      prefix = name.slice(0, cut);
      name = name.slice(cut + 1);
      if (cut < 0 || Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155) throw new PackError(`"${f.path}" is too long a path.`);
    }
    const put = (s: string, at: number, len: number) => header.write(s, at, len, "utf8");
    const oct = (n: number, len: number) => n.toString(8).padStart(len - 1, "0") + "\0";
    put(name, 0, 100);
    put(oct(0o644, 8), 100, 8);
    put(oct(0, 8), 108, 8);
    put(oct(0, 8), 116, 8);
    put(oct(f.content.length, 12), 124, 12);
    put(oct(mtime, 12), 136, 12);
    put("        ", 148, 8); // checksum is computed with this field as spaces
    put("0", 156, 1);
    put("ustar\0", 257, 6);
    put("00", 263, 2);
    put(prefix, 345, 155);
    let sum = 0;
    for (const b of header) sum += b;
    put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
    blocks.push(header, f.content, Buffer.alloc((512 - (f.content.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

/**
 * The files in a source archive (as tarGz or `tar -czf` makes it): regular files only, with
 * ustar, pax and GNU long names. Folders, links and macOS ._ files are left out.
 */
export function untarGz(archive: Buffer): SourceFile[] {
  // Capped: a 3 MB upload can be made to expand to gigabytes and take the gateway down with it.
  let tar: Buffer;
  try {
    tar = gunzipSync(archive, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch (e) {
    if ((e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") throw new PackError(`The deploy's files unpack to more than ${MAX_UNPACKED_BYTES / 1e6} MB.`);
    throw e;
  }
  const files: SourceFile[] = [];
  let longName: string | null = null;
  for (let off = 0; off + 512 <= tar.length; ) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const field = (at: number, len: number) => h.subarray(at, at + len).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(field(124, 12).trim() || "0", 8);
    const type = field(156, 1) || "0";
    const body = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf8"))?.[1] ?? null;
      continue;
    }
    if (type === "L") {
      longName = body.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    if (type === "g") continue;
    const prefix = field(257, 6) === "ustar" ? field(345, 155) : "";
    const name = longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    longName = null;
    if (type !== "0" && type !== "7") continue;
    const path = name.replace(/^(\.\/)+/, "");
    if (!path || path.endsWith("/") || /(^|\/)\._[^/]*$/.test(path)) continue;
    files.push({ path, content: Buffer.from(body) });
  }
  return files;
}

/**
 * A deploy's files as the builder made them: without the server and Dockerfile Kuriko adds to a
 * pages-only tool (prepare adds the current ones again on the next deploy), and never .env files.
 */
export function builderFiles(files: SourceFile[]): SourceFile[] {
  const added = (f: SourceFile) =>
    (f.path === STATIC_SERVER && f.content.toString("utf8").startsWith("// Added by Kuriko:")) ||
    (f.path === "Dockerfile" && f.content.toString("utf8").startsWith("# Added by Kuriko: this tool is just pages"));
  return files.filter((f) => !added(f) && !isSecretsFile(f.path));
}

const STATIC_SERVER = "kuriko-static.mjs";

const STATIC_DOCKERFILE = `# Added by Kuriko: this tool is just pages, served by ${STATIC_SERVER}.
FROM node:24-slim
WORKDIR /app
COPY . .
CMD ["node", "${STATIC_SERVER}"]
`;

const STATIC_SERVER_JS = `// Added by Kuriko: serves this tool's pages under the path Kuriko gives it (/t/<id>/).
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./", import.meta.url));
const hidden = new Set(["Dockerfile", "${STATIC_SERVER}"]);
const types = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8", ".woff2": "font/woff2",
};

createServer(async (req, res) => {
  const prefix = req.headers["x-forwarded-prefix"] || "";
  let path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (prefix && path.startsWith(prefix)) path = path.slice(prefix.length);
  if (!path || path.endsWith("/")) path += "index.html";
  const file = normalize(join(root, path));
  const name = file.slice(root.length);
  if (!file.startsWith(root) || hidden.has(name) || name.split(sep).some((p) => p.startsWith("."))) return void res.writeHead(404).end("Not found");
  try {
    const body = await readFile(file);
    res.writeHead(200, { "content-type": types[extname(file).toLowerCase()] || "application/octet-stream" }).end(body);
  } catch {
    // Pages without a file of their own (app-style routes) get the main page.
    if (!extname(file)) return void res.writeHead(200, { "content-type": types[".html"] }).end(await readFile(join(root, "index.html")));
    res.writeHead(404).end("Not found");
  }
}).listen(Number(process.env.PORT || 8080));
`;
