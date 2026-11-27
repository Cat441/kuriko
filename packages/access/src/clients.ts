// MCP clients: the apps people may connect to Kuriko with (Claude Code, Codex, …). Each identifies
// itself at sign-in by a client metadata document URL (CIMD) that its maker publishes. An install
// lists the clients it allows in policy.yaml (`clients:`), by a short name from KNOWN_CLIENTS or by
// any other client's document URL. Which data someone sees never depends on the client: the person's
// own grants apply either way. This only decides which apps may act on someone's behalf.

export interface KnownClient {
  /** The name policy.yaml uses. */
  id: string;
  name: string;
  /** Where people use it, for the install question and the file's comments. */
  where: string;
  /**
   * The maker's metadata document URLs. `*` stands for one path segment (Codex publishes a
   * document per MCP server under one path).
   */
  documents: string[];
  /**
   * Set for apps people build in that can't connect yet, with why. They're listed (commented out in
   * policy.yaml, greyed out at install) so the file shows the whole picture, but allowing one is
   * refused until it can actually sign in.
   */
  notYet?: string;
}

/**
 * Clients whose published metadata documents have been checked to exist and describe them, then the
 * builders that can't connect yet. Check `notYet` ones again before turning them on: these change often.
 */
export const KNOWN_CLIENTS: readonly KnownClient[] = [
  { id: "claude-code", name: "Claude Code", where: "terminal and IDEs", documents: ["https://claude.ai/oauth/claude-code-client-metadata"] },
  { id: "claude", name: "Claude", where: "claude.ai, desktop and mobile apps", documents: ["https://claude.ai/oauth/mcp-oauth-client-metadata"] },
  {
    id: "codex",
    name: "Codex",
    where: "OpenAI's CLI and IDE extension",
    documents: ["https://chatgpt.com/oauth/codex/client.json", "https://chatgpt.com/oauth/codex/*/client.json"],
  },
  // Seen in a real connect attempt from Codex in the ChatGPT app (2026-11-13): ChatGPT's one document
  // for all its connectors, so allowing it allows ChatGPT in general. It authenticates at the token
  // endpoint with private_key_jwt (keys at chatgpt.com/oauth/jwks.json), not as a public client.
  { id: "chatgpt", name: "ChatGPT", where: "chatgpt.com and its apps, including Codex there", documents: ["https://chatgpt.com/oauth/client.json"] },
  { id: "vscode", name: "VS Code", where: "GitHub Copilot's agent mode", documents: ["https://vscode.dev/oauth/client-metadata.json"] },
  { id: "cursor", name: "Cursor", where: "Cursor's editor and cloud agents", documents: ["https://cursor.com/oauth/mcp-client.json"] },
  // Seen in a real connect attempt (the client_id of its authorize request), then fetched.
  { id: "lovable", name: "Lovable", where: "Lovable's workspace connectors", documents: ["https://api.lovable.dev/.well-known/oauth-client"] },
  // Sign in to custom MCP servers with OAuth, but no metadata document has been found for them yet:
  // they may register themselves (dynamic client registration), which Kuriko doesn't accept yet. The
  // surest check is to start connecting one and read the client_id in the authorize URL it opens.
  { id: "replit", name: "Replit", where: "Replit Agent's MCP servers", documents: [], notYet: "signs in without a metadata document" },
  { id: "bolt", name: "Bolt", where: "Bolt's connectors", documents: [], notYet: "signs in without a metadata document" },
  { id: "v0", name: "v0", where: "Vercel's v0", documents: [], notYet: "custom MCP sign-in unconfirmed" },
];

/** The clients an install can allow today. */
export const SUPPORTED_CLIENTS = KNOWN_CLIENTS.filter((c) => !c.notYet);

/** What an install allows when its policy.yaml has no clients section (and what installs had before). */
export const DEFAULT_CLIENTS: readonly string[] = ["claude-code", "claude"];

const known = new Map(KNOWN_CLIENTS.map((c) => [c.id, c]));
export const knownClient = (id: string) => known.get(id);

/** A metadata document URL as CIMD requires it: https, a path, no fragment or credentials. */
export function isClientDocumentUrl(s: string): boolean {
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return false;
  }
  return u.protocol === "https:" && u.pathname.length > 1 && !u.hash && !u.username && !u.password && u.href === s;
}

const SEGMENT = "[A-Za-z0-9_-]+";
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pattern = (doc: string) => new RegExp(`^${doc.split("*").map(escape).join(SEGMENT)}$`);

/** The metadata document patterns an entry stands for: a known client's, or the URL itself. */
export const documentsOf = (entry: string) => known.get(entry)?.documents ?? [entry];

/**
 * Which allowed entry, if any, a client's metadata document URL belongs to. `entries` are the
 * install's clients (short names or URLs).
 */
export function allowedClient(clientId: string, entries: readonly string[]): string | null {
  for (const e of entries) for (const doc of documentsOf(e)) if (doc.includes("*") ? pattern(doc).test(clientId) : doc === clientId) return e;
  return null;
}

/** How an entry reads in a plan: "Codex", or the URL of a client Kuriko doesn't know by name. */
export const clientLabel = (entry: string) => known.get(entry)?.name ?? entry;
