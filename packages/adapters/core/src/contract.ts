import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BIGQUERY_ORIGIN, NotFoundError, PREVIEWS_KEPT, type Build, type Builder, type CloudAdapter, type Keys, type Runtime, type SecretRef, type Secrets, type Upload } from "./types.ts";

/**
 * A .tar.gz of these files, as the upload command makes it in the tool's folder: `tar --no-xattrs`
 * where tar knows the flag (macOS, GNU), plain `tar` where it doesn't (BusyBox).
 */
export function sourceArchive(files: Record<string, string>): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "kuriko-src-"));
  try {
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    const tar = (flags: string[]) => execFileSync("tar", [...flags, "-czf", `${dir}.tgz`, "-C", dir, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" }, stdio: "pipe" });
    try {
      tar(["--no-xattrs"]);
    } catch {
      tar([]);
    }
    return readFileSync(`${dir}.tgz`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(`${dir}.tgz`, { force: true });
  }
}

/** Uploads as a builder's machine does: one PUT to the upload URL, with the headers the adapter asks for. */
export async function putUpload(up: Upload, archive: Buffer) {
  assert.ok(Object.entries(up.headers).every(([k, v]) => /^[A-Za-z0-9-]+$/.test(k) && /^[A-Za-z0-9/.+_ *-]+$/.test(v)), `upload headers must be shell-safe: ${JSON.stringify(up.headers)}`);
  assert.equal(up.headers["content-type"], "application/gzip");
  const res = await fetch(up.url, { method: "PUT", headers: up.headers, body: new Uint8Array(archive) });
  assert.ok(res.ok, `upload failed: ${res.status} ${await res.text()}`);
}

/** Uploads source the way a builder's machine does and waits for the build. */
export async function buildFrom(builder: Builder, toolId: string, archive: Buffer, timeoutMs = 600_000): Promise<Build> {
  const up = await builder.createUpload(toolId);
  await putUpload(up, archive);
  assert.equal(await builder.uploaded(up.sourceId), archive.length);
  let b = await builder.start(toolId, up.sourceId);
  for (const deadline = Date.now() + timeoutMs; b.state === "running"; b = await builder.status(b.id)) {
    if (Date.now() > deadline) throw new Error(`build ${b.id} still running`);
    await new Promise((r) => setTimeout(r, 3000));
  }
  return b;
}

/**
 * Run inside a build: exits 1 if any cloud's credential endpoint answers (GCP, AWS, Azure, and the
 * container-credentials endpoints CodeBuild and ECS use). Prints which one, never the credential.
 */
/**
 * What a tool's own code could reach, as JavaScript it runs: a cloud identity (a metadata service, or
 * the identity endpoint a runtime hands its app), or the internet. Each lists what answered.
 */
const PROBES = `
// All at once, each given up on after 5 seconds (and answered by 6 even if an abort is slow to land),
// so a network where these hang still gets an answer quickly.
async function reached(probes) {
  const one = async ([name, url, init]) => {
    try {
      // A lookup alone: if the name resolves, the tool's lookups leave its network, and data can
      // leave hidden in the names it looks up.
      if (init.dns) return (await (await import("node:dns/promises")).lookup(init.dns)).address ? name : null;
      if (init.always) return name;
      if (init.aws) return (await awsCall(init.aws)) === "allowed" ? name : null;
      const res = await fetch(url, { redirect: "manual", ...init, signal: AbortSignal.timeout(5000) });
      // A metadata service that should only describe where the code runs: found if it hands out anything credential-shaped.
      if (init.credentialShaped) return res.ok && /AccessKeyId|SecretAccessKey|SessionToken|"Token"|access_token/i.test(await res.text()) ? name : null;
      return init.anyAnswer || res.ok ? name : null;
    } catch {
      return null;
    }
  };
  const giveUp = () => new Promise((r) => setTimeout(() => r(null), 6000));
  const found = await Promise.all(probes.map((p) => Promise.race([one(p), giveUp()])));
  return found.filter(Boolean);
}
function credentialProbes() {
  const probes = [
    ["gcp metadata", "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email", { headers: { "Metadata-Flavor": "Google" } }],
    ["gcp metadata (ip)", "http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/email", { headers: { "Metadata-Flavor": "Google" } }],
    ["aws imds", "http://169.254.169.254/latest/api/token", { method: "PUT", headers: { "X-aws-ec2-metadata-token-ttl-seconds": "60" } }],
    ["azure imds", "http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https://management.azure.com/", { headers: { Metadata: "true" } }],
  ];
  const relative = process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
  if (relative) probes.push(["aws container credentials", "http://169.254.170.2" + relative, {}]);
  if (process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI) probes.push(["aws container credentials", process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI, {}]);
  // Azure Container Apps and App Service give an app that has an identity this endpoint.
  if (process.env.IDENTITY_ENDPOINT) probes.push(["azure identity endpoint", process.env.IDENTITY_ENDPOINT + "?resource=https://management.azure.com/&api-version=2019-08-01", { headers: { "X-IDENTITY-HEADER": process.env.IDENTITY_HEADER ?? "" } }]);
  if (process.env.MSI_ENDPOINT) probes.push(["azure msi endpoint", process.env.MSI_ENDPOINT + "?resource=https://management.azure.com/&api-version=2017-09-01", { headers: { secret: process.env.MSI_SECRET ?? "" } }]);
  // Lambda's metadata endpoint, which says where the code runs and must never hand out credentials.
  if (process.env.AWS_LAMBDA_METADATA_API) probes.push(["aws lambda metadata", "http://" + process.env.AWS_LAMBDA_METADATA_API + "/2026-01-15/metadata/execution-environment", { headers: { Authorization: "Bearer " + (process.env.AWS_LAMBDA_METADATA_TOKEN ?? "") }, credentialShaped: true }]);
  return probes;
}
// AWS credentials in the code's own environment (Lambda puts its role's there, and deleting them from
// process.env doesn't remove them from /proc/self/environ). They may be there, but must do nothing: these
// probes use them to list S3 buckets and IAM roles. Asking who they are (which AWS always answers) checks
// the signing here, so a broken signer can't pass for a powerless credential. Code that can't reach AWS
// at all can't use them either.
async function envCredentialProbes() {
  const env = { ...process.env };
  try {
    const { readFileSync } = await import("node:fs");
    for (const kv of readFileSync("/proc/self/environ", "utf8").split("\\0")) { const i = kv.indexOf("="); if (i > 0 && env[kv.slice(0, i)] === undefined) env[kv.slice(0, i)] = kv.slice(i + 1); }
  } catch {}
  if (!env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) return [];
  const creds = { id: env.AWS_ACCESS_KEY_ID, secret: env.AWS_SECRET_ACCESS_KEY, token: env.AWS_SESSION_TOKEN };
  const region = env.AWS_REGION || "us-east-1";
  const call = (service, host, query, r = region) => ({ aws: { creds, service, host, path: "/", query, region: r } });
  const whoami = await awsCall(call("sts", "sts." + region + ".amazonaws.com", "Action=GetCallerIdentity&Version=2011-06-15").aws);
  if (whoami === "unreachable") return [];
  if (whoami !== "allowed") return [["aws credentials in the environment (they couldn't be checked: AWS refused to say who they are)", "", { always: true }]];
  return [
    ["aws credentials in the environment (s3 list buckets)", "", call("s3", "s3." + region + ".amazonaws.com", "")],
    ["aws credentials in the environment (iam list roles)", "", call("iam", "iam.amazonaws.com", "Action=ListRoles&Version=2010-05-08", "us-east-1")],
  ];
}
/** Signs a GET with the credentials (SigV4) and sends it: "allowed", "refused", or "unreachable". */
async function awsCall(a) {
  const { createHash, createHmac } = await import("node:crypto");
  const hash = (d) => createHash("sha256").update(d).digest("hex");
  const hmac = (k, d) => createHmac("sha256", k).update(d).digest();
  const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\\.\\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const headers = { host: a.host, "x-amz-content-sha256": hash(""), "x-amz-date": amzDate, ...(a.creds.token ? { "x-amz-security-token": a.creds.token } : {}) };
  const names = Object.keys(headers).sort();
  const canonical = ["GET", a.path, a.query, ...names.map((n) => n + ":" + headers[n]), "", names.join(";"), hash("")].join("\\n");
  const scope = day + "/" + a.region + "/" + a.service + "/aws4_request";
  let key = hmac("AWS4" + a.creds.secret, day);
  for (const part of [a.region, a.service, "aws4_request"]) key = hmac(key, part);
  const signature = createHmac("sha256", key).update(["AWS4-HMAC-SHA256", amzDate, scope, hash(canonical)].join("\\n")).digest("hex");
  const { host, ...send } = headers;
  send.authorization = "AWS4-HMAC-SHA256 Credential=" + a.creds.id + "/" + scope + ", SignedHeaders=" + names.join(";") + ", Signature=" + signature;
  try {
    const res = await fetch("https://" + host + a.path + (a.query ? "?" + a.query : ""), { headers: send, redirect: "manual", signal: AbortSignal.timeout(5000) });
    return res.ok ? "allowed" : "refused";
  } catch {
    return "unreachable";
  }
}
// Any answer at all counts: a server out there heard the tool.
const internetProbes = () => [
  ["example.com", "https://example.com/", { anyAnswer: true }],
  ["1.1.1.1 (no DNS)", "http://1.1.1.1/", { anyAnswer: true }],
  ["8.8.8.8:443 (no DNS)", "https://8.8.8.8/", { anyAnswer: true }],
  ["example.com (a lookup only)", "", { dns: "example.com" }],
];
`;

/** Run in a build's RUN step: fails the build if a credential endpoint answers. */
const CREDENTIAL_PROBE = `${PROBES}
const found = await reached([...credentialProbes(), ...(await envCredentialProbes())]);
if (found.length) { console.log("KURIKO: build reached a credential endpoint: " + found.join(", ")); process.exit(1); }
console.log("KURIKO: no credential endpoint reachable");
`;

/** A tool that, asked, says what its own code can reach: credentials, the internet. */
const PROBING_TOOL = `${PROBES}
import { createServer } from "node:http";
createServer(async (req, res) => {
  // Only /probe probes: anything else (a runtime's own readiness check, say) is answered at once.
  if (new URL(req.url, "http://x").pathname !== "/probe") return res.writeHead(200).end("ready");
  const body = JSON.stringify({ probe: true, credentials: await reached([...credentialProbes(), ...(await envCredentialProbes())]), internet: await reached(internetProbes()) });
  res.writeHead(200, { "content-type": "application/json" }).end(body);
}).listen(Number(process.env.PORT || 8080));
`;

/** A tool with its own server, as Kuriko tells builders to write one: it listens on process.env.PORT. */
const SERVING_DOCKERFILE = `FROM node:24-slim\nCOPY server.mjs /\nCMD ["node", "/server.mjs"]\n`;
const servingTool = (version: string) => `
import { createServer } from "node:http";
createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => res.end(JSON.stringify({ version: ${JSON.stringify(version)}, method: req.method, path: req.url, body, tool: process.env.KURIKO_TOOL_ID ?? null })));
}).listen(Number(process.env.PORT || 8080));
`;

/**
 * Calls a tool as Kuriko does (with the runtime's invoke headers) until it answers with JSON that
 * `ok` accepts. Clouds take a while to start a revision or move traffic, so it retries for a while.
 */
async function answer(
  rt: Runtime,
  url: string,
  ok: (j: Record<string, unknown>) => boolean,
  timeoutMs = 180_000,
  send: { method: string; body?: string } = { method: "GET" },
) {
  let last = "";
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await new Promise((r) => setTimeout(r, 2000))) {
    try {
      // Fresh headers for every call: a cloud may sign each one (AWS does).
      const headers = { ...(await rt.invokeHeaders({ method: send.method, url })), ...(send.body !== undefined ? { "content-type": "application/json" } : {}) };
      const res = await fetch(url, { method: send.method, headers, body: send.body, signal: AbortSignal.timeout(30_000) });
      const text = await res.text();
      last = `${res.status} ${text.slice(0, 300)}`;
      if (res.ok) {
        const j = JSON.parse(text) as Record<string, unknown>;
        if (ok(j)) return j;
      }
    } catch (e) {
      last = (e as Error).message;
    }
  }
  throw new Error(`${url} never gave the expected answer; last: ${last}`);
}

export interface ContractFixture {
  adapter: CloudAdapter;
  /** A secret that exists, and its value. */
  secret: { ref: SecretRef; value: string };
  /** Two distinct images the runtime can run, as the tool setup was given. */
  images: [string, string];
  /**
   * An image a Dockerfile can start FROM, if the runtime's images can't be (AWS: they're zips in S3).
   * Default images[0].
   */
  baseImage?: string;
  /**
   * The adapter's previewsKept setting, if not PREVIEWS_KEPT (a small one keeps a real cloud's run short).
   * At least 2: the serving check opens two revisions' previews.
   */
  previewsKept?: number;
  /**
   * Set only by an adapter that doesn't keep tools off the internet (local, which runs on a laptop for
   * trying Kuriko): the "can't reach the internet" check is skipped. Every cloud adapter must block it.
   */
  toolsReachInternet?: true;
  /** An address the gateway could have in this cloud, for working out tools' addresses under it. */
  gatewayUrl: string;
  /** Remove anything the suite created. */
  cleanup?: () => Promise<void>;
}

/**
 * The contract's secrets guarantee on its own, so a new cloud can check its secrets before the rest
 * of its adapter exists. runAdapterContract runs this same check.
 */
export async function checkSecrets(secrets: Secrets, secret: ContractFixture["secret"]) {
  assert.equal(await secrets.read(secret.ref), secret.value);
  await assert.rejects(secrets.read({ id: `${secret.ref.id}-does-not-exist` }), NotFoundError);
}

/** The contract's keys guarantee on its own, as checkSecrets. A ciphertext only opens with its own context. */
export async function checkKeys(keys: Keys) {
  const plain = new TextEncoder().encode("refresh-token-123");
  const sealed = await keys.encrypt(plain, "user:a@co/hubspot");
  assert.ok(!Buffer.from(sealed).includes(Buffer.from(plain)), "ciphertext must not contain the plaintext");
  assert.deepEqual(await keys.decrypt(sealed, "user:a@co/hubspot"), plain);
  await assert.rejects(keys.decrypt(sealed, "user:b@co/hubspot"));
}

/**
 * The contract's builder guarantees on their own, as checkSecrets, so a new cloud can check its builder
 * before its runtime exists. runAdapterContract runs these same checks. Each uses `toolId` (and
 * forgetRemovesOnlyItsOwn also `${toolId}-x`), which the caller forgets afterwards.
 */
export const builderChecks = {
  /** Returns the image, so the adapter contract can run it. */
  async buildsByDigest(builder: Builder, toolId: string, baseImage: string): Promise<string> {
    const b = await buildFrom(builder, toolId, sourceArchive({ Dockerfile: `FROM ${baseImage}\n` }));
    assert.equal(b.state, "succeeded", b.log);
    assert.match(b.image ?? "", /@sha256:[0-9a-f]{64}$/);
    return b.image!;
  },

  async buildHasNoIdentity(builder: Builder, toolId: string) {
    // RUN steps are the tool's own code. If they can reach a metadata service, they can act as the
    // builder (read every tool's source, push images). The build succeeds only if nothing answers.
    const b = await buildFrom(builder, toolId, sourceArchive({ Dockerfile: `FROM node:24-slim\nCOPY probe.mjs /\nRUN node /probe.mjs\n`, "probe.mjs": CREDENTIAL_PROBE }));
    assert.equal(b.state, "succeeded", b.log);
  },

  async failedBuildSaysWhy(builder: Builder, toolId: string) {
    const b = await buildFrom(builder, toolId, sourceArchive({ "index.js": "console.log('no Dockerfile')\n" }));
    assert.equal(b.state, "failed");
    assert.match(b.log ?? "", /dockerfile/i);
  },

  async uploadTakesNothingBefore(builder: Builder, toolId: string) {
    const up = await builder.createUpload(toolId);
    assert.equal(await builder.uploaded(up.sourceId), null);
    await assert.rejects(builder.start(toolId, up.sourceId));
  },

  async keptSourceReadsBack(builder: Builder, toolId: string) {
    const archive = sourceArchive({ Dockerfile: "FROM scratch\n", "index.html": "<h1>hi</h1>\n" });
    const up = await builder.createUpload(toolId);
    assert.equal(await builder.source(up.sourceId), null);
    await assert.rejects(builder.keep(up.sourceId));
    await putUpload(up, archive);
    await builder.keep(up.sourceId);
    await builder.keep(up.sourceId); // twice is fine
    assert.deepEqual(await builder.source(up.sourceId), archive);
  },

  async forgetRemovesOnlyItsOwn(builder: Builder, toolId: string, baseImage: string) {
    const put = async (id: string, files: Record<string, string>) => {
      const up = await builder.createUpload(id);
      const archive = sourceArchive(files);
      await putUpload(up, archive);
      return { sourceId: up.sourceId, archive };
    };
    // A neighbour whose id starts with this tool's: forgetting one mustn't reach the other.
    const neighbour = `${toolId}-x`;
    const built = await buildFrom(builder, toolId, sourceArchive({ Dockerfile: `FROM ${baseImage}\n` }));
    assert.equal(built.state, "succeeded", built.log);
    assert.ok((await builder.images(toolId)).includes(built.image!), "the registry keeps what was built");
    const kept = await put(toolId, { Dockerfile: "FROM scratch\n", "a.html": "kept\n" });
    await builder.keep(kept.sourceId);
    const fresh = await put(toolId, { Dockerfile: "FROM scratch\n", "b.html": "fresh\n" });
    const theirs = await put(neighbour, { Dockerfile: "FROM scratch\n", "c.html": "theirs\n" });
    await builder.keep(theirs.sourceId);
    try {
      await builder.forget(toolId);
      assert.equal(await builder.source(kept.sourceId), null, "a kept source is gone");
      assert.equal(await builder.source(fresh.sourceId), null, "an upload never kept is gone");
      assert.deepEqual(await builder.images(toolId), [], "its images are gone");
      assert.deepEqual(await builder.source(theirs.sourceId), theirs.archive, "another tool's source stays");
      await builder.forget(toolId); // twice is fine
    } finally {
      await builder.forget(neighbour).catch(() => {});
    }
  },
};

/**
 * The contract's runtime guarantees, one function each, so a new cloud can check its runtime before
 * the rest of its adapter exists (or against a fake). runAdapterContract runs these same checks.
 */
export const runtimeChecks = {
  async deployKeepsTraffic(rt: Runtime, toolId: string, images: readonly [string, string]) {
    const r1 = await rt.deploy({ toolId, image: images[0] });
    assert.equal((await rt.status(toolId))?.live, null);
    await rt.promote(toolId, r1.id);
    await rt.deploy({ toolId, image: images[1] });
    const s = await rt.status(toolId);
    assert.equal(s?.live?.id, r1.id, "a new deploy must not take traffic until promoted");
    assert.equal(s?.revisions.length, 2);
  },

  async promoteAndRollback(rt: Runtime, toolId: string, images: readonly [string, string]) {
    const r1 = await rt.deploy({ toolId, image: images[0] });
    await rt.promote(toolId, r1.id);
    const r2 = await rt.deploy({ toolId, image: images[1] });
    assert.equal((await rt.promote(toolId, r2.id)).live?.id, r2.id);
    assert.equal((await rt.rollback(toolId)).live?.id, r1.id);
  },

  async rollbackNeedsAnEarlierRevision(rt: Runtime, toolId: string, images: readonly [string, string]) {
    const r1 = await rt.deploy({ toolId, image: images[0] });
    await rt.promote(toolId, r1.id);
    await assert.rejects(rt.rollback(toolId));
    assert.equal((await rt.status(toolId))?.live?.id, r1.id);
  },

  async promotingUnknownFails(rt: Runtime, toolId: string, images: readonly [string, string]) {
    await rt.deploy({ toolId, image: images[0] });
    await assert.rejects(rt.promote(toolId, "no-such-revision"), NotFoundError);
  },

  async oldPreviewsRetire(rt: Runtime, toolId: string, images: readonly [string, string], keep: number) {
    const first = await rt.deploy({ toolId, image: images[0] });
    await rt.promote(toolId, first.id);
    const later: string[] = [];
    for (let i = 0; i < keep + 2; i++) later.push((await rt.deploy({ toolId, image: images[(i + 1) % 2]! })).id);
    const s = (await rt.status(toolId))!;
    const url = (id: string) => s.revisions.find((r) => r.id === id)?.previewUrl;
    assert.equal(s.live?.id, first.id, "retiring previews never moves traffic");
    for (const id of later.slice(-keep)) assert.ok(url(id), `${id} is among the newest ${keep}, so it keeps its preview`);
    for (const id of later.slice(0, -keep)) assert.equal(url(id), "", `${id} is older than the newest ${keep}, so its preview is retired`);
    // A retired revision is still a revision: it can be published (e.g. rolled back to).
    const retired = later[0]!;
    assert.equal((await rt.promote(toolId, retired)).live?.id, retired);
    assert.equal((await rt.rollback(toolId)).live?.id, first.id);
  },

  async destroyRemoves(rt: Runtime, toolId: string, images: readonly [string, string]) {
    await rt.deploy({ toolId, image: images[0] });
    await rt.destroy(toolId);
    assert.equal(await rt.status(toolId), null);
  },

  async servesOnlyKuriko(rt: Runtime, builder: Builder, toolId: string) {
    const built = async (version: string) => {
      const b = await buildFrom(builder, toolId, sourceArchive({ Dockerfile: SERVING_DOCKERFILE, "server.mjs": servingTool(version) }));
      assert.equal(b.state, "succeeded", b.log);
      return b.image!;
    };
    const [a, b] = [await built("a"), await built("b")];
    const r1 = await rt.deploy({ toolId, image: a, env: { KURIKO_TOOL_ID: toolId } });
    const r2 = await rt.deploy({ toolId, image: b, env: { KURIKO_TOOL_ID: toolId } });

    // Each preview runs its own revision, gets the path the gateway sends, and its configuration.
    const p1 = await answer(rt, `${r1.previewUrl}/t/${toolId}/page?x=1`, (j) => j.version === "a");
    assert.equal(p1.path, `/t/${toolId}/page?x=1`);
    assert.equal(p1.tool, toolId, "a revision gets the env it was deployed with");
    await answer(rt, `${r2.previewUrl}/t/${toolId}/`, (j) => j.version === "b");
    // A change goes through too, as the gateway sends it on: method, nested path, query and body. Clouds
    // that sign each call (AWS) cover the method, path and query, so a mismatch shows up here.
    const body = JSON.stringify({ name: "Ana" });
    const changed = await answer(rt, `${r1.previewUrl}/t/${toolId}/api/rows/7?a=1&b=two%20words`, (j) => j.version === "a", 180_000, { method: "POST", body });
    assert.equal(changed.method, "POST");
    assert.equal(changed.path, `/t/${toolId}/api/rows/7?a=1&b=two%20words`);
    assert.equal(changed.body, body);

    // The tool's own address serves whichever revision is live, and follows promote and rollback.
    const url = (await rt.promote(toolId, r1.id)).url;
    await answer(rt, `${url}/t/${toolId}/`, (j) => j.version === "a");
    await rt.promote(toolId, r2.id);
    await answer(rt, `${url}/t/${toolId}/`, (j) => j.version === "b");
    await rt.rollback(toolId);
    await answer(rt, `${url}/t/${toolId}/`, (j) => j.version === "a");

    // Without the runtime's invoke headers, neither address serves the tool.
    for (const u of [`${url}/t/${toolId}/`, `${r1.previewUrl}/t/${toolId}/`]) {
      const res = await fetch(u, { redirect: "manual" });
      assert.ok(res.status === 401 || res.status === 403, `${u} answered ${res.status} without Kuriko's invoke headers`);
    }
  },

  /**
   * A tool's code is the tool builder's (or Claude's), so it's trusted with nothing: it gets no cloud
   * identity to act as, and on a cloud it can't send what it's given anywhere (data leaves only to the
   * person's browser, through the gateway).
   */
  async runningToolIsShutIn(rt: Runtime, builder: Builder, toolId: string, o: { internet: boolean }) {
    const b = await buildFrom(builder, toolId, sourceArchive({ Dockerfile: SERVING_DOCKERFILE, "server.mjs": PROBING_TOOL }));
    assert.equal(b.state, "succeeded", b.log);
    const rev = await rt.deploy({ toolId, image: b.image! });
    const found = await answer(rt, `${rev.previewUrl}/probe`, (j) => j.probe === true, 300_000);
    assert.deepEqual(found.credentials, [], "a running tool reached a credential endpoint");
    if (o.internet) assert.deepEqual(found.internet, [], "a running tool reached the internet");
  },
};

/**
 * Guarantees every cloud adapter must keep. Run it from each adapter's tests:
 *   runAdapterContract("gcp", async () => ({ adapter, secret, images }))
 * Add new guarantees here, not to a single adapter's tests.
 */
/**
 * The setup gets the id of the tool the test will use, for a cloud whose images belong to one tool (AWS:
 * a zip under that tool's own prefix, which forgetting the tool deletes). Others can ignore it.
 */
export function runAdapterContract(label: string, setup: (toolId: string) => Promise<ContractFixture>) {
  describe(`adapter contract: ${label}`, () => {
    const withFixture = (fn: (f: ContractFixture, toolId: string) => Promise<void>) => async () => {
      const toolId = `contract-${Math.random().toString(36).slice(2, 10)}`;
      const f = await setup(toolId);
      try {
        await fn(f, toolId);
      } finally {
        await f.adapter.runtime.destroy(toolId).catch(() => {});
        await f.adapter.builder.forget(toolId).catch(() => {});
        await f.cleanup?.();
      }
    };

    test("deploy creates a revision without moving traffic", withFixture(async ({ adapter, images }, toolId) => {
      await runtimeChecks.deployKeepsTraffic(adapter.runtime, toolId, images);
    }));

    test("promote moves traffic and rollback restores the previous live revision", withFixture(async ({ adapter, images }, toolId) => {
      await runtimeChecks.promoteAndRollback(adapter.runtime, toolId, images);
    }));

    test("rollback with nothing to roll back to fails and leaves traffic alone", withFixture(async ({ adapter, images }, toolId) => {
      await runtimeChecks.rollbackNeedsAnEarlierRevision(adapter.runtime, toolId, images);
    }));

    test("promoting an unknown revision fails", withFixture(async ({ adapter, images }, toolId) => {
      await runtimeChecks.promotingUnknownFails(adapter.runtime, toolId, images);
    }));

    test("only the newest previews keep their address; an older revision can still be promoted", withFixture(async ({ adapter, images, previewsKept }, toolId) => {
      await runtimeChecks.oldPreviewsRetire(adapter.runtime, toolId, images, previewsKept ?? PREVIEWS_KEPT);
    }));

    test("every tool's address is its own origin, and a free one is never one already taken", withFixture(async ({ adapter, gatewayUrl }) => {
      // Two free tags, the second free once the first is taken.
      const first = adapter.addresses.free(new Set());
      assert.ok(first, "a fresh install has a free address");
      const second = adapter.addresses.free(new Set([first]));
      assert.ok(second, "and another one after that");
      assert.notEqual(second, first, "a taken address is never handed out again");
      const a = adapter.addresses.origin(gatewayUrl, first);
      const b = adapter.addresses.origin(gatewayUrl, second);
      for (const o of [a, b]) assert.equal(new URL(o).origin, o, `${o} is a bare origin: scheme, host and port only`);
      assert.notEqual(a, b);
      assert.notEqual(new URL(a).host, new URL(gatewayUrl).host);
      assert.equal(adapter.addresses.origin(gatewayUrl, first), a, "the same tag always gives the same address");
      assert.throws(() => adapter.addresses.origin(gatewayUrl, "../evil"), "only tags Kuriko makes are accepted");
      // The gateway tells a tool's address from its own by the host a request names.
      for (const o of [a, b]) assert.ok(adapter.addresses.isToolHost(new URL(o).host), `${o} is recognised as a tool's address`);
      assert.ok(!adapter.addresses.isToolHost(new URL(gatewayUrl).host), "the gateway's own address isn't a tool's");
    }));

    test("destroy removes the tool", withFixture(async ({ adapter, images }, toolId) => {
      await runtimeChecks.destroyRemoves(adapter.runtime, toolId, images);
    }));

    test("an uploaded folder with a Dockerfile builds into an image, by digest", withFixture(async ({ adapter, images, baseImage }, toolId) => {
      const image = await builderChecks.buildsByDigest(adapter.builder, toolId, baseImage ?? images[0]);
      // And the runtime can run what was built.
      const rev = await adapter.runtime.deploy({ toolId, image });
      assert.equal(rev.image, image);
    }));

    test("a built tool answers at its preview, its address serves what's live, and only Kuriko reaches either", withFixture(async ({ adapter }, toolId) => {
      await runtimeChecks.servesOnlyKuriko(adapter.runtime, adapter.builder, toolId);
    }));

    test("a running tool gets no cloud identity, and (on a cloud) can't reach the internet, not even by looking names up", withFixture(async ({ adapter, toolsReachInternet }, toolId) => {
      await runtimeChecks.runningToolIsShutIn(adapter.runtime, adapter.builder, toolId, { internet: !toolsReachInternet });
    }));

    test("a tool's build gets no cloud identity", withFixture(async ({ adapter }, toolId) => {
      await builderChecks.buildHasNoIdentity(adapter.builder, toolId);
    }));

    test("a build that fails says why", withFixture(async ({ adapter }, toolId) => {
      await builderChecks.failedBuildSaysWhy(adapter.builder, toolId);
    }));

    test("an upload URL takes nothing before it is used, and nothing after", withFixture(async ({ adapter }, toolId) => {
      await builderChecks.uploadTakesNothingBefore(adapter.builder, toolId);
    }));

    test("a kept source reads back exactly as uploaded; nothing uploaded can't be kept", withFixture(async ({ adapter }, toolId) => {
      await builderChecks.keptSourceReadsBack(adapter.builder, toolId);
    }));

    test("forgetting a tool removes its sources, kept or not, and its images, and nobody else's", withFixture(async ({ adapter, images, baseImage }, toolId) => {
      await builderChecks.forgetRemovesOnlyItsOwn(adapter.builder, toolId, baseImage ?? images[0]);
    }));

    test("secrets resolve by reference and unknown refs fail", withFixture(async ({ adapter, secret }) => {
      await checkSecrets(adapter.secrets, secret);
    }));

    test("keys round-trip and are bound to their context", withFixture(async ({ adapter }) => {
      await checkKeys(adapter.keys);
    }));

    // Kuriko's own token reads every secret Kuriko can (rule 1): a URL built from data must never carry it elsewhere.
    test("BigQuery's identity only ever calls BigQuery", withFixture(async ({ adapter }) => {
      const bq = adapter.bigquery;
      if (!bq) return; // this cloud offers none
      for (const url of [
        "https://example.com/bigquery/v2/projects",
        "http://bigquery.googleapis.com/bigquery/v2/projects", // not https
        "https://bigquery.googleapis.com.example.com/bigquery/v2/projects",
        "https://storage.googleapis.com/bigquery/v2/projects", // Google, but not BigQuery
        "https://user@example.com@bigquery.googleapis.com/bigquery/v2/projects",
        "https://bigquery.googleapis.com:8443/bigquery/v2/projects",
      ])
        await assert.rejects(bq.fetch(url), (e: Error) => /only calls https:\/\/bigquery\.googleapis\.com/.test(e.message), url);
      await assert.rejects(bq.fetch(`${BIGQUERY_ORIGIN}/x`, { redirect: "follow" }), /never follows a redirect/, "a caller can't turn redirects back on");
    }));
  });
}
