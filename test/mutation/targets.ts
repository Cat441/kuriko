// What run.ts plants bugs in, and the survivors that are known and explained. Every target is code
// behind README's "Rules that don't bend" or a check that guards them. Add a target when such code
// is added; add to KNOWN only with a reason a reviewer would accept ("harmless: ..." when the change
// can't alter behaviour, "accepted: ..." for a gap with a reason and, where it should close, a
// tracked follow-up). Entries match on the line's code, so they survive the line moving.

export interface Target {
  /** Picked with `node test/mutation/run.ts <name>`; a name before "-" picks all its parts. */
  name: string;
  file: string;
  /** Line ranges to plant in (inclusive); every line if left out. */
  lines?: [number, number][];
  /** node --test arguments for the fast tests, run first. */
  unit: string[];
  /** node --test arguments for the integration tests, run only when the fast ones miss a bug. */
  integration?: string[];
}

const GATEWAY_UNIT = ["apps/gateway/src/*.test.ts"];
const GATEWAY_INTEGRATION = ["test/integration/gateway.test.ts"];

export const TARGETS: Target[] = [
  // Deny by default, masking and row rules (pure; its own tests must catch everything).
  { name: "access-policy", file: "packages/access/src/policy.ts", unit: ["packages/access/src/*.test.ts"] },
  { name: "access-rows", file: "packages/access/src/rows.ts", unit: ["packages/access/src/*.test.ts"] },
  { name: "access-data", file: "packages/access/src/data-access.ts", unit: ["packages/access/src/*.test.ts"] },
  // Identity only from a verified token.
  { name: "auth", file: "apps/gateway/src/auth.ts", unit: GATEWAY_UNIT, integration: GATEWAY_INTEGRATION },
  // Every tool on its own address, and what reaches a tool's code.
  { name: "origins", file: "apps/gateway/src/origins.ts", unit: GATEWAY_UNIT, integration: ["test/integration/tool-origins.test.ts", ...GATEWAY_INTEGRATION] },
  { name: "proxy", file: "apps/gateway/src/tools-proxy.ts", unit: GATEWAY_UNIT, integration: ["test/integration/tools-proxy.test.ts", ...GATEWAY_INTEGRATION] },
  // The gateway's and kuriko-web's database roles.
  { name: "roles", file: "packages/db/src/roles.ts", unit: ["packages/db/src/*.test.ts"], integration: ["test/integration/db-roles.test.ts", "test/integration/web-role.test.ts", ...GATEWAY_INTEGRATION] },
  // The MCP tools: registering, deploying, sharing, reading company data (all but records, below).
  { name: "server", file: "apps/gateway/src/server.ts", lines: [[1, 406], [522, 896]], unit: GATEWAY_UNIT, integration: GATEWAY_INTEGRATION },
  // Claude changing and taking back records, as the person.
  { name: "records", file: "apps/gateway/src/server.ts", lines: [[407, 521]], unit: GATEWAY_UNIT, integration: GATEWAY_INTEGRATION },
  { name: "record-queries", file: "packages/db/src/queries.ts", lines: [[452, 546]], unit: ["packages/db/src/*.test.ts"], integration: GATEWAY_INTEGRATION },
  { name: "collections", file: "apps/gateway/src/collections.ts", unit: GATEWAY_UNIT, integration: GATEWAY_INTEGRATION },
  // kuriko-web's sign-in: where to go after it, Workspace groups, the IdP recheck, cookies on tool hosts.
  // (Its Next.js server code, admin.ts, principal.ts, pass.ts and teams.ts, is checked by test/e2e,
  // not yet by planted bugs.)
  { name: "web-oauth-resume", file: "apps/web/src/lib/oauth-resume.ts", unit: ["apps/web/src/lib/*.test.ts"] },
  { name: "web-groups", file: "apps/web/src/lib/google-groups.ts", unit: ["apps/web/src/lib/*.test.ts"] },
  { name: "web-recheck", file: "apps/web/src/lib/idp-recheck.ts", unit: ["apps/web/src/lib/*.test.ts"] },
  { name: "web-cookies", file: "apps/web/src/lib/host-cookies.ts", unit: ["apps/web/src/lib/*.test.ts"] },
  // kuriko upgrade: never deletes, never moves backwards, a dry run changes nothing.
  { name: "cli-upgrade", file: "apps/cli/src/upgrade.ts", lines: [[27, 170]], unit: ["test/cli/*.test.ts"] },
  { name: "cli-steps", file: "apps/cli/src/steps.ts", lines: [[269, 286], [415, 427]], unit: ["test/cli/*.test.ts"] },
  { name: "cli-config", file: "apps/cli/src/config.ts", lines: [[486, 490]], unit: ["test/cli/*.test.ts"] },
];

export interface Known {
  target: string;
  /** The change, as run.ts writes it ("=== -> !=="). */
  op: string;
  /** Part of the line's code (trimmed). */
  code: string;
  why: string;
}

export const KNOWN: Known[] = [
  { target: "access-policy", op: "> -> >=", code: ".reduce<Role>((best, r) => (rank[r.role] > rank[best] ? r.role : best), \"Viewer\");", why: "harmless: a tie means the same role either way" },
  { target: "access-policy", op: "true -> false", code: "| { allowed: true; grants: { group: string; grant: Grant }[] }", why: "harmless: a type" },
  { target: "access-policy", op: "false -> true", code: "| { allowed: false; reason: string };", why: "harmless: a type" },
  { target: "access-policy", op: "?? -> ||", code: "const roles = (t.shares ?? [])", why: "harmless: shares is a list, never falsy otherwise" },
  { target: "access-policy", op: "?? -> ||", code: ".filter((s) => (s.kind === \"person\" ? s.who.toLowerCase() === email : (p.teams ?? p.idpGro", why: "harmless: teams is a list when set" },
  { target: "access-policy", op: "?? -> ||", code: "if (t.visibility === \"org\") roles.push(t.everyoneRole ?? \"editor\");", why: "harmless: everyoneRole is never an empty string" },
  { target: "access-policy", op: "?? -> ||", code: "const dead = uniqueMasks(d.grants.flatMap(({ grant }) => grant.mask ?? [])).filter((m) => ", why: "harmless: mask is a list when set" },
  { target: "access-policy", op: "true -> false", code: "policyError: true as const,", why: "harmless: the gateway checks the key is there, not its value (server.ts)" },
  { target: "access-policy", op: "?? -> ||", code: "const grants = d.grants.map(({ grant }) => ({ mask: new Set((grant.mask ?? []).map(maskKey", why: "harmless: mask is a list when set" },
  { target: "access-policy", op: "&& -> ||", code: "let level: object[] = rows.filter((r) => r !== null && typeof r === \"object\");", why: "harmless in practice: drivers return objects" },
  { target: "access-policy", op: "|| -> &&", code: "if (!v || typeof v !== \"object\" || Array.isArray(v)) return false;", why: "harmless: gives the same answer for every input" },
  { target: "access-rows", op: "true -> false", code: "else problems.push(`${at}.${field}: give a value (text, a number, true/false or $me), or a", why: "harmless: words in a message" },
  { target: "access-rows", op: "false -> true", code: "else problems.push(`${at}.${field}: give a value (text, a number, true/false or $me), or a", why: "harmless: words in a message" },
  { target: "access-data", op: "?? -> ||", code: "const masks = grants.map((g) => ({ fields: new Set(g.mask ?? []), everyRow: !g.rows }));", why: "harmless: mask is a list when set" },
  { target: "access-data", op: "?? -> ||", code: "const e = byConnector.get(gr.connector) ?? { resources: new Set(), via: new Set() };", why: "harmless: the map never holds a falsy entry" },
  { target: "auth", op: "< -> <=", code: "if (Date.now() - lastFetch < MIN_REFRESH_MS) return;", why: "harmless: the same millisecond" },
  { target: "auth", op: "?? -> ||", code: "jwks.filter((k) => k.kid && k.kty === \"RSA\" && (k.use ?? \"sig\") === \"sig\").map((k) => [k.k", why: "harmless: only a key with use \"\" would differ" },
  { target: "auth", op: "< -> <=", code: "if (typeof payload.exp !== \"number\" || payload.exp + SKEW_S < now) throw new AuthError(\"ex", why: "harmless: the same second" },
  { target: "auth", op: "> -> >=", code: "if (typeof payload.nbf === \"number\" && payload.nbf - SKEW_S > now) throw new AuthError(\"no", why: "harmless: the same second" },
  { target: "proxy", op: "?? -> ||", code: "const activity = o.activity ?? noActivity;", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "proxy", op: "=== -> !==", code: "if (m && m[1] !== \"_pass\" && (req.method === \"GET\" || req.method === \"HEAD\") && isNavigati", why: "harmless: only a HEAD navigation would differ; browsers navigate with GET" },
  { target: "proxy", op: "?? -> ||", code: "const pass = form.get(\"pass\") ?? \"\";", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "proxy", op: "?? -> ||", code: "const to = form.get(\"to\") ?? \"\";", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "proxy", op: "?? -> ||", code: "req.headers[\"sec-fetch-mode\"] === \"navigate\" || (req.method === \"GET\" && /text\\/html/.test", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "proxy", op: "?? -> ||", code: "\"x-forwarded-host\": req.headers.host ?? \"\",", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "proxy", op: "?? -> ||", code: "out[\"content-security-policy\"] = [String(res.getHeader(\"content-security-policy\")), ...[ou", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "proxy", op: "?? -> ||", code: "const html = /^text\\/html/i.test(String(ur.headers[\"content-type\"] ?? \"\")) && !ur.headers[", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "proxy", op: "?? -> ||", code: "if (withBar && html && Number(ur.headers[\"content-length\"] ?? 0) <= MAX_BAR_PAGE) {", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "proxy", op: "?? -> ||", code: "res.writeHead(ur.statusCode ?? 502, out);", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "proxy", op: "?? -> ||", code: "res.writeHead(ur.statusCode ?? 502, { ...out, \"content-length\": String(Buffer.byteLength(p", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "proxy", op: "?? -> ||", code: "`<span style=\"all:initial;color:#fafafa;font:inherit\">Preview <span style=\"all:initial;col", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "proxy", op: "?? -> ||", code: "for (const part of (header ?? \"\").split(\";\")) {", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "proxy", op: "> -> >=", code: "if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());", why: "harmless: a cookie with an empty name" },
  { target: "proxy", op: "> -> >=", code: "if (size > max) throw new RangeError(\"body too large\");", why: "harmless: a body of exactly the limit" },
  { target: "record-queries", op: "> -> >=", code: "const [r] = await sql<{ n: number }[]>`select count(*)::int as n from tool_record_changes ", why: "harmless: a change at exactly the cut-off instant" },
  { target: "record-queries", op: "true -> false", code: "): Promise<{ restored: number; kept: number; changedBy: string | null; undone?: true; refu", why: "harmless: a type" },
  { target: "collections", op: "?? -> ||", code: "for (const r of c.required ?? [])", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "collections", op: "?? -> ||", code: "for (const r of schema.required ?? []) {", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "collections", op: "=== -> !==", code: "const text = typeof f.content === \"string\" ? f.content : f.content.toString(\"utf8\");", why: "harmless: a string's toString and a Buffer read as text give the same text" },
  { target: "cli-upgrade", op: "< -> <=", code: "return c === 0 ? \"same\" : c < 0 ? \"forward\" : \"backward\";", why: "harmless: c === 0 is handled the line before" },
  { target: "cli-upgrade", op: "?? -> ||", code: "const from = configuredVersion(dir) ?? \"unknown\";", why: "harmless: configuredVersion is null or a non-empty string" },
  { target: "cli-upgrade", op: "if (! -> if (", code: "if (!isRelease(from) && !isRelease(to)) return versionOrder(REPO, from, to);", why: "accepted: development builds only; the CLI's tests run it as a release" },
  { target: "cli-upgrade", op: "&& -> ||", code: "if (!RELEASE && !opts.dryRun) {", why: "accepted: development builds only; the CLI's tests run it as a release" },
  { target: "cli-upgrade", op: "if (! -> if (", code: "if (!RELEASE && !opts.dryRun) {", why: "accepted: development builds only; the CLI's tests run it as a release" },
  { target: "cli-upgrade", op: "&& -> ||", code: "const base = !RELEASE && !isRelease(from) ? ((await sameFilesAncestor(REPO, from, to)) ?? ", why: "accepted: development builds only; the CLI's tests run it as a release" },
  { target: "cli-upgrade", op: "?? -> ||", code: "const base = !RELEASE && !isRelease(from) ? ((await sameFilesAncestor(REPO, from, to)) ?? ", why: "accepted: development builds only; the CLI's tests run it as a release" },
  { target: "cli-upgrade", op: "=== -> !==", code: "const commits = dir_ === \"forward\" && !RELEASE ? await commitsBetween(base, to) : [];", why: "accepted: development builds only; the CLI's tests run it as a release" },
  { target: "cli-upgrade", op: "=== -> !==", code: "say(`  ${commits.length} commit${commits.length === 1 ? \"\" : \"s\"}:`);", why: "accepted: development builds only; the CLI's tests run it as a release" },
  { target: "cli-upgrade", op: "> -> >=", code: "if (commits.length > 12) say(dim(`    … and ${commits.length - 12} more`));", why: "accepted: development builds only; the CLI's tests run it as a release" },
  { target: "cli-upgrade", op: "if (! -> if (", code: "if (!RELEASE) {", why: "accepted: development builds only; the CLI's tests run it as a release" },
  { target: "cli-upgrade", op: "true -> false", code: "const yes = await confirm(\"\\nUpgrade?\", true).catch((e: unknown) => {", why: "accepted: the real upgrade, after a typed yes; not tested yet" },
  { target: "cli-upgrade", op: "if (! -> if (", code: "if (!yes) {", why: "accepted: the real upgrade, after a typed yes; not tested yet" },
  { target: "cli-upgrade", op: "!== -> ===", code: "await offerCommit([dir], `Upgrade ${a.project} to Kuriko ${to}${from !== \"unknown\" && from", why: "accepted: the real upgrade, after a typed yes; not tested yet" },
  { target: "cli-upgrade", op: "&& -> ||", code: "await offerCommit([dir], `Upgrade ${a.project} to Kuriko ${to}${from !== \"unknown\" && from", why: "accepted: the real upgrade, after a typed yes; not tested yet" },
  { target: "cli-steps", op: "?? -> ||", code: "await run(\"terraform\", [\"plan\", \"-input=false\", ...(targets ?? []).map((t) => `-target=${t", why: "harmless: null and no targets plan the same" },
  { target: "cli-steps", op: "true -> false", code: "files.forEach((f, i) => (saved[i] ? writeFileSync(f, saved[i]!) : rmSync(f, { force: true ", why: "harmless: force only matters for a file already gone" },
  { target: "cli-config", op: "?? -> ||", code: "return (plan.resource_changes ?? [])", why: "harmless: resource_changes is a list when set" },
  { target: "records", op: "> -> >=", code: "if (problems.length) return refuse(`Nothing was changed. ${problems.slice(0, 20).join(\". \"", why: "harmless: how many problems a message lists" },
  { target: "records", op: "> -> >=", code: "const tooBig = (data: Record<string, unknown>) => (Buffer.byteLength(JSON.stringify(data))", why: "harmless: a record of exactly the limit" },
  { target: "records", op: "> -> >=", code: "if (\"missing\" in r) return refuse(`Nothing was changed. ${tool.name}'s \"${collection}\" has", why: "harmless: how many missing ids a message lists" },
  { target: "records", op: "> -> >=", code: "...(r.unchanged > 0 && { unchanged: r.unchanged, why: \"These already held those values.\" }", why: "harmless: whether a zero count is mentioned" },
  { target: "records", op: "> -> >=", code: "return text({ restored: u.restored, ...(u.kept > 0 && { kept: u.kept, why: \"Someone change", why: "harmless: whether a zero count is mentioned" },
  { target: "cli-steps", op: "true -> false", code: "rmSync(module, { recursive: true, force: true });", why: "harmless: the vendored module is always there when it's removed, so force changes nothing" },
  { target: "web-oauth-resume", op: "|| -> &&", code: "if (!next || !next.startsWith(\"/\") || next.startsWith(\"//\") || next.includes(\"\\\\\")) return", why: "harmless: the URL check below refuses the same inputs (two layers on purpose)" },
  { target: "web-groups", op: "?? -> ||", code: "const getToken = opts.getToken ?? (() => auth!.getAccessToken());", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "web-groups", op: "?? -> ||", code: "const doFetch = opts.fetch ?? fetch;", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "web-groups", op: "?? -> ||", code: "for (const m of body?.memberships ?? []) if (m.preferredMemberKey?.some((k) => k.id?.toLow", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "web-groups", op: "?? -> ||", code: "page = body?.nextPageToken ?? \"\";", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "web-groups", op: "?? -> ||", code: "for (const m of body?.memberships ?? []) for (const k of m.preferredMemberKey ?? []) if (k", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "web-groups", op: "?? -> ||", code: "for (const g of body.groups ?? []) if (g.groupKey?.id) out.push({ email: g.groupKey.id.toL", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "web-groups", op: "?? -> ||", code: "page = body.nextPageToken ?? \"\";", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "web-groups", op: "< -> <=", code: "} while (page && out.length < 20_000);", why: "harmless: a listing of exactly 20,000 groups" },
  { target: "server", op: "true -> false", code: "/** How many rows query_data and open_tool show the model (it gets the true count as well)", why: "harmless: text in a comment-like description" },
  { target: "server", op: "false -> true", code: "Records and company data hold what anyone typed (or Claude found on the web): put them on ", why: "harmless: text in the guide for Claude" },
  { target: "server", op: "=== -> !==", code: "`${missing.join(\", \")} ${missing.length === 1 ? \"doesn't\" : \"don't\"} link ./_kuriko/ui.css", why: "harmless: singular or plural wording" },
  { target: "server", op: "false -> true", code: "if (!connector) return { ok: false as const, reason: `Connector \"${connectorId}\" is not co", why: "accepted: only reachable if a grant names a connector that isn't configured" },
  { target: "server", op: "?? -> ||", code: "read = await connectors.read(connector, resource, p.email, rowFilter(p, connectorId, resou", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "server", op: "true -> false", code: "if (e instanceof NotConnectedError) return { ok: false as const, reason: `${e.message} Ope", why: "harmless: query_data checks the key is there, not its value" },
  { target: "server", op: "true -> false", code: "if (isSourceError(e)) return { ok: false as const, reason: e.message, source: true };", why: "harmless: query_data checks the key is there, not its value" },
  { target: "server", op: "&& -> ||", code: "...(r.rows.length > SAMPLE_ROWS && {", why: "harmless: whether a reply mentions how many more rows there are" },
  { target: "server", op: "> -> >=", code: "...(r.rows.length > SAMPLE_ROWS && {", why: "harmless: whether a reply mentions how many more rows there are" },
  { target: "server", op: "&& -> ||", code: "...(r.truncated && {", why: "harmless: whether a reply mentions it was cut off" },
  { target: "server", op: ".some( -> .every(", code: "const usable = (await listConnectors(sql)).filter((c) => c.credentialMode === \"delegated\" ", why: "accepted: informational: which per-person sources my_connections suggests connecting" },
  { target: "server", op: "=== -> !==", code: "notConnected: usable.filter((c) => !mine.some((m) => m.connector === c.id)).map((c) => ({ ", why: "accepted: informational: which per-person sources my_connections suggests connecting" },
  { target: "server", op: "&& -> ||", code: "for (const r of gr.resources) (by[gr.connector] ??= { resources: [] }).resources.push({ re", why: "accepted: informational: list_connectors' note of masked fields" },
  { target: "server", op: "=== -> !==", code: "Object.assign(by[c.id]!, { kind: c.kind, ...(c.credentialMode === \"delegated\" ? { perPerso", why: "accepted: informational: list_connectors' per-person flag" },
  { target: "server", op: "true -> false", code: "Object.assign(by[c.id]!, { kind: c.kind, ...(c.credentialMode === \"delegated\" ? { perPerso", why: "accepted: informational: list_connectors' per-person flag" },
  { target: "server", op: "false -> true", code: "id, name, description, owner: ownerEmail, visibility, ...(liveUrl ? { open: openUrl(id) } ", why: "accepted: informational: list_tools' published flag" },
  { target: "server", op: "?? -> ||", code: "records: saved.find((x) => x.collection === c)?.records ?? 0,", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "server", op: "true -> false", code: "if (bad) return text(`\"${bad}\" isn't a valid field name.`, true);", why: "accepted: isError on a refusal: the message says what's wrong either way" },
  { target: "server", op: "?? -> ||", code: "const [page, total] = await Promise.all([listRecordPage(sql, id, collection, { ...q, limit", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "server", op: "> -> >=", code: "if (Buffer.byteLength(JSON.stringify(data)) > MAX_RECORD_BYTES) bad.push(`it's over ${MAX_", why: "harmless: a record of exactly the size limit" },
  { target: "server", op: "> -> >=", code: "if (problems.length) return refuse(`Nothing was added. ${problems.slice(0, 20).join(\". \")}", why: "harmless: how many problems a message lists" },
  { target: "server", op: "> -> >=", code: "if ((await countRecords(sql, id)) + rows.length > MAX_RECORDS_PER_TOOL) return refuse(`${t", why: "harmless: a tool at exactly its record limit" },
  { target: "server", op: "?? -> ||", code: "await upsertTool(sql, { id, name, description, kind, ownerEmail: existing?.ownerEmail ?? p", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "server", op: "?? -> ||", code: "return text({ registered: true, id, visibility: existing?.visibility ?? \"private\", ...(dec", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "server", op: "=== -> !==", code: ": deploy === \"live\" ? null", why: "accepted: which deploy get_tool_source reads when asked for live or none" },
  { target: "server", op: "=== -> !==", code: "if (!d) return deploy === \"live\" || !deploy ? `${tool.id} has no ${deploy === \"live\" ? \"li", why: "accepted: which deploy get_tool_source reads when asked for live or none" },
  { target: "server", op: "|| -> &&", code: "if (!d) return deploy === \"live\" || !deploy ? `${tool.id} has no ${deploy === \"live\" ? \"li", why: "accepted: which deploy get_tool_source reads when asked for live or none" },
  { target: "server", op: "true -> false", code: "`(Kuriko follows the source's paging, up to ${MAX_ROWS}; truncated is true only past that,", why: "harmless: text in the guide for Claude" },
  { target: "server", op: "true -> false", code: "if (!base && remove?.length) return text(\"remove only works with base: without one, the fi", why: "accepted: isError on a refusal: the message says what's wrong either way" },
  { target: "server", op: "true -> false", code: "if (!base && !files.length) return text(\"No files to deploy.\", true);", why: "accepted: isError on a refusal: the message says what's wrong either way" },
  { target: "server", op: "?? -> ||", code: "const given: SourceFile[] = files.map((f) => ({ path: f.path.replace(/^\\.\\//, \"\"), content", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "server", op: "true -> false", code: "if (typeof from === \"string\") return text(from, true);", why: "accepted: isError on a refusal: the message says what's wrong either way" },
  { target: "server", op: "?? -> ||", code: "for (const r of remove ?? []) {", why: "harmless: ?? on a value that's never falsy otherwise" },
  { target: "server", op: "true -> false", code: "if (!byPath.delete(r.replace(/^\\.\\//, \"\"))) return text(`\"${r}\" isn't in ${from.d.id}, so ", why: "accepted: isError on a refusal: the message says what's wrong either way" },
  { target: "server", op: "=== -> !==", code: "const missing = wanted ? [...wanted].filter((x) => !from.files.some((f) => f.path === x)) ", why: "accepted: informational: get_tool_source naming paths it didn't find" },
  { target: "server", op: ".some( -> .every(", code: "const missing = wanted ? [...wanted].filter((x) => !from.files.some((f) => f.path === x)) ", why: "accepted: informational: get_tool_source naming paths it didn't find" },
  { target: "server", op: "|| -> &&", code: "const binary = !isUtf8(f.content) || f.content.includes(0);", why: "accepted: informational: get_tool_source spotting binary files" },
  { target: "server", op: "&& -> ||", code: "...(missing.length > 0 && { notFound: missing }),", why: "harmless: whether a zero count is mentioned" },
  { target: "server", op: "> -> >=", code: "...(missing.length > 0 && { notFound: missing }),", why: "harmless: whether a zero count is mentioned" },
  { target: "server", op: "=== -> !==", code: "...(leftOut > 0 && { leftOut: `${leftOut} file${leftOut === 1 ? \"\" : \"s\"} listed without c", why: "harmless: whether a zero count is mentioned" },
  { target: "server", op: "&& -> ||", code: "...(leftOut > 0 && { leftOut: `${leftOut} file${leftOut === 1 ? \"\" : \"s\"} listed without c", why: "harmless: whether a zero count is mentioned" },
  { target: "server", op: "> -> >=", code: "...(leftOut > 0 && { leftOut: `${leftOut} file${leftOut === 1 ? \"\" : \"s\"} listed without c", why: "harmless: whether a zero count is mentioned" },
  { target: "server", op: "&& -> ||", code: "next: tool.visibility === \"private\" && !tool.shares.length ? \"Only you (and admins) can op", why: "harmless: wording of a reply" },
  { target: "server", op: "true -> false", code: "if (e instanceof LifecycleError) return text(e.message, true);", why: "accepted: isError on a refusal: the message says what's wrong either way" },
  { target: "server", op: "true -> false", code: "return text({ filed: true, requestId, status: \"pending admin review\" });", why: "harmless: a field in a reply" },
  { target: "server", op: "true -> false", code: "return \"policyError\" in r || \"sourceError\" in r ? { ok: false as const, reason: r.reason, ", why: "harmless: query_data checks the key is there, not its value" },
];
