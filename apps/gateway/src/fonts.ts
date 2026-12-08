// Kuriko's fonts (fonts/) at every tool's own address, under ./_kuriko/fonts/. ui.css and the UI kit
// share this one copy, so nothing on a tool's pages comes from a font host outside it.
import { readdirSync, readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";

const DIR = new URL("./fonts/", import.meta.url);
const TYPES: Record<string, string> = { woff2: "font/woff2", css: "text/css; charset=utf-8", txt: "text/plain; charset=utf-8" };
// Only the files in the folder, read once: a request's path is looked up, never joined to a directory.
const FILES = new Map(readdirSync(DIR).map((name) => [`fonts/${name}`, readFileSync(new URL(name, DIR))]));

/** Whether a _kuriko/ path is a font's. */
export const isFontPath = (path: string) => path.startsWith("fonts/");

export function serveFont(res: ServerResponse, path: string) {
  const body = FILES.get(path);
  if (!body) return void res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("No such font file.");
  const ext = path.slice(path.lastIndexOf(".") + 1);
  // The font files never change under a name; the stylesheet naming them can.
  const cache = ext === "woff2" ? "public, max-age=31536000, immutable" : "no-cache";
  res.writeHead(200, { "content-type": TYPES[ext]!, "cache-control": cache, "x-content-type-options": "nosniff" }).end(body);
}
