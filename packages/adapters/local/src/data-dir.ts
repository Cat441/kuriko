// Where a checkout's local cloud keeps what must survive a restart: outside the repository, in
// ~/.kuriko/local-cloud/<checkout>-<id>. Inside it, kuriko-web's dev server (which watches the whole
// repository, for the workspace packages) saw every write a tool build made, and refreshed every
// open page each time. The id is the checkout's path, so two checkouts never share one.
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

export function localDataDir(checkout: string): string {
  const root = resolve(checkout);
  const id = createHash("sha256").update(root).digest("hex").slice(0, 8);
  return join(homedir(), ".kuriko", "local-cloud", `${basename(root)}-${id}`);
}
