import { createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type Server } from "node:http";
import { connect } from "node:net";

/**
 * The header that carries Kuriko's invoke token. The gateway drops any x-kuriko-* header that comes
 * from a browser, so only the gateway can set it.
 */
export const INVOKE_HEADER = "x-kuriko-invoke";
export const ISSUER = "kuriko";
/** The longest a token may be valid for, and how far clocks may disagree. */
const MAX_LIFETIME_S = 15 * 60;
const SKEW_S = 60;

export interface DoormanConfig {
  /** The tool this doorman guards: tokens must name it (aud = "tool:<id>"). */
  toolId: string;
  /** The gateway's public signing keys (P-256), by key id. */
  keys: Record<string, JsonWebKey>;
  /** The port the tool listens on, on localhost. None: Kuriko's placeholder, before anything is published. */
  upstreamPort?: number;
  now?: () => number;
}

const b64json = (part: string): Record<string, unknown> | null => {
  try {
    const v = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
};

/**
 * Whether `token` is a JWT the gateway signed for this tool, now. ES256 only, from a key it was
 * given; anything else (another algorithm, "none", another tool, expired, too long-lived) fails.
 */
export function validToken(token: string | undefined, toolId: string, keys: Map<string, KeyObject>, nowS: number): boolean {
  const parts = token?.split(".");
  if (!parts || parts.length !== 3) return false;
  const [h, p, s] = parts as [string, string, string];
  const header = b64json(h);
  const payload = b64json(p);
  if (!header || !payload || header.alg !== "ES256" || typeof header.kid !== "string") return false;
  const key = keys.get(header.kid);
  if (!key) return false;
  const signature = Buffer.from(s, "base64url");
  if (signature.length !== 64) return false;
  if (!verify("sha256", Buffer.from(`${h}.${p}`), { key, dsaEncoding: "ieee-p1363" }, signature)) return false;
  const { iss, aud, iat, exp } = payload;
  if (iss !== ISSUER || aud !== `tool:${toolId}` || typeof iat !== "number" || typeof exp !== "number") return false;
  return iat <= nowS + SKEW_S && exp > nowS - SKEW_S && exp - iat <= MAX_LIFETIME_S;
}

const PLACEHOLDER = `<!doctype html><meta charset="utf-8"><title>Not published yet</title><p>This tool hasn't been published yet.</p>\n`;

/** The request's headers, less the token: a tool never sees one it could replay elsewhere. */
function forwarded(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const { [INVOKE_HEADER]: _token, ...rest } = headers;
  return rest;
}

/**
 * A tool's front door. Every request to the tool's app reaches this first, by whatever route (the
 * app's address, a preview's, or another app in the same environment calling it by name), and goes
 * on to the tool on localhost only with a token the gateway signed for this tool.
 */
export function createDoorman(cfg: DoormanConfig): Server {
  const keys = new Map(Object.entries(cfg.keys).map(([kid, jwk]) => [kid, createPublicKey({ key: jwk, format: "jwk" })]));
  for (const k of keys.values()) if (k.asymmetricKeyType !== "ec" || k.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("Doorman keys must be P-256");
  const now = cfg.now ?? Date.now;
  const allowed = (req: IncomingMessage) => {
    const t = req.headers[INVOKE_HEADER];
    return validToken(Array.isArray(t) ? undefined : t, cfg.toolId, keys, Math.floor(now() / 1000));
  };

  const server = createServer((req, res) => {
    if (!allowed(req)) {
      req.resume();
      res.writeHead(401, { "content-type": "text/plain; charset=utf-8" }).end("Open this tool through Kuriko.\n");
      return;
    }
    if (!cfg.upstreamPort) {
      req.resume();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PLACEHOLDER);
      return;
    }
    const up = request({ host: "127.0.0.1", port: cfg.upstreamPort, method: req.method, path: req.url, headers: forwarded(req.headers) }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.rawHeaders);
      r.pipe(res);
    });
    up.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain; charset=utf-8" }).end("The tool isn't answering.\n");
      else res.destroy();
    });
    req.pipe(up);
  });

  // WebSockets and other upgrades: checked the same way, then the bytes go both ways untouched.
  server.on("upgrade", (req, socket, head) => {
    if (!allowed(req) || !cfg.upstreamPort) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
      return;
    }
    const up = connect(cfg.upstreamPort, "127.0.0.1", () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i]!.toLowerCase() !== INVOKE_HEADER) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      up.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on("error", () => socket.destroy());
    socket.on("error", () => up.destroy());
  });
  return server;
}
