// The UI kit (packages/ui-kit) at every tool's own address: ./_kuriko/ui/<version>/kit.js and the rest.
// The same files for every tool and person, so they're cached for good: a version never changes once
// it ships (a new kit is a new version). Built into the gateway image; locally, by npm run try.
import { existsSync, readFileSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServerResponse } from "node:http";

const KIT_DIR = process.env.KURIKO_UI_KIT_DIR || fileURLToPath(new URL("../../../packages/ui-kit/dist", import.meta.url));
const TYPES: Record<string, string> = { ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".txt": "text/plain; charset=utf-8" };
const PATH = /^ui\/([1-9][0-9]*)\/((?:chunks\/)?[a-zA-Z0-9_-]+\.(?:js|css|txt))$/;
const cache = new Map<string, Buffer>();

/** Whether a _kuriko/ path is the kit's. */
export const isKitPath = (path: string) => path.startsWith("ui/");

export function serveKit(res: ServerResponse, path: string) {
  const m = PATH.exec(path);
  if (!m) return void res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("No such file in Kuriko's UI kit.");
  const file = normalize(join(KIT_DIR, m[1]!, m[2]!));
  if (!file.startsWith(KIT_DIR + sep)) return void res.writeHead(404).end();
  let body = cache.get(file);
  if (!body) {
    if (!existsSync(file)) {
      const built = existsSync(join(KIT_DIR, m[1]!, "kit.js"));
      return void res
        .writeHead(404, { "content-type": "text/plain; charset=utf-8" })
        .end(built ? "No such file in Kuriko's UI kit." : "Kuriko's UI kit isn't built on this gateway. Locally: npm run build -w @kuriko/ui-kit (npm run try does it).");
    }
    body = readFileSync(file);
    cache.set(file, body);
  }
  const type = TYPES[m[2]!.slice(m[2]!.lastIndexOf("."))]!;
  res.writeHead(200, { "content-type": type, "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" }).end(body);
}
