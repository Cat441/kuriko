import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { NotFoundError, buildFrom, builderChecks, putUpload, sourceArchive } from "@kuriko/adapter-core";
import { AwsBuilder, BUILD_SCRIPT, buildspec, MAX_BUILDSPEC } from "./builder.ts";
import { credentialSource } from "./credentials.ts";
import { S3Bucket } from "./s3.ts";
import type { AwsCredentials } from "./sigv4.ts";

const REGION = "eu-west-2";
const BUCKET = "acme-kuriko-tools";
const PROJECT = "kuriko-tool-builds";
const HOST = `${BUCKET}.s3.${REGION}.amazonaws.com`;
const CREDS: AwsCredentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "not-a-real-secret", sessionToken: "tok" };
const hex = (n: number) => randomBytes(n).toString("hex");

// The names in a zip, from its central directory: read here rather than with
// pack.ts's own code, so a mistake there can't hide in the check.
function zipNames(zip: Uint8Array): string[] {
  const b = Buffer.from(zip);
  const end = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, "a zip ends with its directory");
  const count = b.readUInt16LE(end + 10);
  let at = b.readUInt32LE(end + 16);
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    assert.equal(b.readUInt32LE(at), 0x02014b50, "a directory entry");
    const nameLen = b.readUInt16LE(at + 28), extraLen = b.readUInt16LE(at + 30), commentLen = b.readUInt16LE(at + 32);
    names.push(b.subarray(at + 46, at + 46 + nameLen).toString("utf8"));
    at += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

interface FakeBuild {
  id: string;
  buildStatus: string;
  env: Record<string, string>;
  exportedEnvironmentVariables?: { name: string; value: string }[];
  logs: { groupName: string; streamName: string };
  log: string[];
}

/** S3 (one versioned bucket), CodeBuild and CloudWatch Logs, as their APIs answer. */
function fakeAws() {
  const objects = new Map<string, { version: string; data: Buffer | null }[]>();
  const builds = new Map<string, FakeBuild>();
  const started: Record<string, unknown>[] = [];
  const current = (key: string) => {
    const v = objects.get(key)?.at(-1);
    return v && v.data ? v.data : null;
  };
  const putVersion = (key: string, data: Buffer | null) => objects.set(key, [...(objects.get(key) ?? []), { version: hex(8), data }]);
  const xml = (body: string) => new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, { headers: { "content-type": "application/xml" } });
  const s3Error = (status: number, code: string) => new Response(`<Error><Code>${code}</Code><Message>${code} (fake)</Message></Error>`, { status });

  const fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const u = new URL(input);
    const method = init.method ?? "GET";
    const headers = (init.headers ?? {}) as Record<string, string>;
    assert.equal(init.redirect ?? "error", "error");
    if (u.host === HOST) {
      const key = decodeURIComponent(u.pathname.slice(1));
      if (u.searchParams.has("X-Amz-Signature")) {
        // A presigned upload: signed for if-none-match, which S3 then holds it to.
        assert.equal(method, "PUT");
        assert.match(u.searchParams.get("X-Amz-SignedHeaders")!, /if-none-match/);
        if (headers["if-none-match"] !== "*") return s3Error(403, "SignatureDoesNotMatch");
        if (current(key)) return s3Error(412, "PreconditionFailed");
        putVersion(key, Buffer.from(init.body as Uint8Array));
        return new Response(null, { status: 200 });
      }
      assert.match(headers.authorization!, new RegExp(`^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/\\d{8}/${REGION}/s3/aws4_request, SignedHeaders=[a-z0-9;-]*x-amz-content-sha256`));
      if (method === "HEAD") return current(key) ? new Response(null, { headers: { "content-length": String(current(key)!.length) } }) : new Response(null, { status: 404 });
      if (method === "GET" && key) return current(key) ? new Response(new Uint8Array(current(key)!)) : s3Error(404, "NoSuchKey");
      if (method === "PUT" && headers["x-amz-copy-source"]) {
        const from = decodeURIComponent(headers["x-amz-copy-source"].slice(BUCKET.length + 2));
        if (headers["if-none-match"] === "*" && current(key)) return s3Error(412, "PreconditionFailed");
        if (!current(from)) return s3Error(404, "NoSuchKey");
        putVersion(key, current(from));
        return xml("<CopyObjectResult><ETag>x</ETag></CopyObjectResult>");
      }
      if (method === "GET" && u.searchParams.has("versions")) {
        const prefix = u.searchParams.get("prefix") ?? "";
        const rows = [...objects].filter(([k]) => k.startsWith(prefix)).flatMap(([k, vs]) => vs.map((v) => (v.data ? `<Version><Key>${k}</Key><VersionId>${v.version}</VersionId></Version>` : `<DeleteMarker><Key>${k}</Key><VersionId>${v.version}</VersionId></DeleteMarker>`)));
        return xml(`<ListVersionsResult><IsTruncated>false</IsTruncated>${rows.join("")}</ListVersionsResult>`);
      }
      if (method === "GET" && u.searchParams.get("list-type") === "2") {
        const prefix = u.searchParams.get("prefix") ?? "";
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && current(k));
        return xml(`<ListBucketResult><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join("")}</ListBucketResult>`);
      }
      if (method === "DELETE") {
        const vs = objects.get(key)?.filter((v) => v.version !== u.searchParams.get("versionId"));
        if (vs?.length) objects.set(key, vs);
        else objects.delete(key);
        return new Response(null, { status: 204 });
      }
      return s3Error(400, "NotImplemented");
    }
    const target = headers["x-amz-target"];
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    if (u.host === `codebuild.${REGION}.amazonaws.com` && target === "CodeBuild_20161006.StartBuild") {
      started.push(body);
      const env = Object.fromEntries((body.environmentVariablesOverride as { name: string; value: string }[]).map((e) => [e.name, e.value]));
      const id = `${PROJECT}:${randomUUID()}`;
      const b: FakeBuild = { id, buildStatus: "IN_PROGRESS", env, logs: { groupName: "/aws/codebuild/kuriko", streamName: id.split(":")[1]! }, log: [] };
      builds.set(id, b);
      return Response.json({ build: { id, buildStatus: "IN_PROGRESS" } });
    }
    if (u.host === `codebuild.${REGION}.amazonaws.com` && target === "CodeBuild_20161006.BatchGetBuilds") {
      return Response.json({ builds: (body.ids as string[]).map((i) => builds.get(i)).filter(Boolean) });
    }
    if (u.host === `logs.${REGION}.amazonaws.com` && target === "Logs_20140328.GetLogEvents") {
      const b = [...builds.values()].find((x) => x.logs.streamName === body.logStreamName);
      return Response.json({ events: (b?.log ?? []).map((message) => ({ message: `${message}\n` })) });
    }
    return Response.json({ __type: "UnknownOperationException" }, { status: 400 });
  }) as typeof globalThis.fetch;

  /** Finishes a build as the real one would: a zip for its tool, or a failure with a log. */
  const finish = (id: string, o: { fail?: string; artifact?: string } = {}) => {
    const b = builds.get(id)!;
    if (o.fail) {
      b.buildStatus = "FAILED";
      b.log = ["Building the tool's image", o.fail];
      return;
    }
    const zip = randomBytes(64);
    const sha = hex(32);
    const key = `artifacts/${b.env.KURIKO_TOOL}/${sha}.zip`;
    putVersion(key, zip);
    b.buildStatus = "SUCCEEDED";
    b.exportedEnvironmentVariables = [{ name: "KURIKO_ARTIFACT", value: o.artifact ?? `s3://${BUCKET}/${key}@sha256:${sha}` }];
  };
  return { fetch, objects, builds, started, finish };
}

function setup(o: { credentials?: AwsCredentials } = {}) {
  const aws = fakeAws();
  const builder = new AwsBuilder({ region: REGION, bucket: BUCKET, project: PROJECT, credentials: async () => o.credentials ?? CREDS, fetch: aws.fetch });
  return { aws, builder };
}

/** Uploads through the fake (putUpload uses the global fetch). */
async function upload(aws: ReturnType<typeof fakeAws>, builder: AwsBuilder, toolId: string, archive: Buffer) {
  const up = await builder.createUpload(toolId);
  const saved = globalThis.fetch;
  globalThis.fetch = aws.fetch;
  try {
    await putUpload(up, archive);
  } finally {
    globalThis.fetch = saved;
  }
  return up;
}

describe("aws builder (offline)", () => {
  test("an upload link creates one source, once, and says so in what it signs", async () => {
    const { aws, builder } = setup();
    const up = await builder.createUpload("crm");
    assert.match(up.sourceId, /^sources\/crm\/[0-9a-f]{16}\.tgz$/);
    const u = new URL(up.url);
    assert.equal(u.host, HOST);
    assert.equal(u.pathname, `/${up.sourceId}`);
    assert.equal(u.searchParams.get("X-Amz-Expires"), "1800");
    assert.equal(u.searchParams.get("X-Amz-SignedHeaders"), "host;if-none-match");
    assert.deepEqual(up.headers, { "content-type": "application/gzip", "if-none-match": "*" });
    for (const [k, v] of Object.entries(up.headers)) assert.match(`${k}${v}`, /^[A-Za-z0-9\-/.+_ *]+$/);
    await upload(aws, builder, "crm", Buffer.from("first")).then(() => {});
    const second = await aws.fetch(up.url, { method: "PUT", headers: up.headers, body: Buffer.from("x") });
    assert.equal(second.status, 200, "a fresh link");
    assert.equal((await aws.fetch(up.url, { method: "PUT", headers: up.headers, body: Buffer.from("again") })).status, 412, "never replaced");
  });

  test("an upload link never outlives the credentials that signed it", async () => {
    const soon = setup({ credentials: { ...CREDS, expiresAt: new Date(Date.now() + 10 * 60_000) } });
    const up = await soon.builder.createUpload("crm");
    assert.ok(Number(new URL(up.url).searchParams.get("X-Amz-Expires")) <= 600);
    const now = setup({ credentials: { ...CREDS, expiresAt: new Date(Date.now() + 30_000) } });
    await assert.rejects(now.builder.createUpload("crm"), /expire too soon/);
  });

  test("keeps the contract's upload and source guarantees", async () => {
    const { aws, builder } = setup();
    const saved = globalThis.fetch;
    globalThis.fetch = aws.fetch;
    try {
      await builderChecks.uploadTakesNothingBefore(builder, "crm");
      await builderChecks.keptSourceReadsBack(builder, "crm");
    } finally {
      globalThis.fetch = saved;
    }
  });

  test("a build runs Kuriko's script on the tool's source, in the configured project", async () => {
    const { aws, builder } = setup();
    const up = await upload(aws, builder, "crm", sourceArchive({ Dockerfile: "FROM node:24-slim\n" }));
    const b = await builder.start("crm", up.sourceId);
    assert.deepEqual(b, { id: b.id, state: "running" });
    const s = aws.started[0]!;
    assert.equal(s.projectName, PROJECT);
    assert.equal(s.buildspecOverride, buildspec());
    assert.deepEqual(s.environmentVariablesOverride, [
      { name: "KURIKO_BUCKET", value: BUCKET, type: "PLAINTEXT" },
      { name: "KURIKO_SOURCE", value: up.sourceId, type: "PLAINTEXT" },
      { name: "KURIKO_TOOL", value: "crm", type: "PLAINTEXT" },
    ]);
  });

  test("a build starts only from a source uploaded for that tool", async () => {
    const { aws, builder } = setup();
    const up = await upload(aws, builder, "crm", Buffer.from("x"));
    await assert.rejects(builder.start("billing", up.sourceId), NotFoundError);
    await assert.rejects(builder.start("crm", "sources/crm/../billing/0123456789abcdef.tgz"), NotFoundError);
    await assert.rejects(builder.start("crm", (await builder.createUpload("crm")).sourceId), /Nothing uploaded/);
    assert.equal(aws.started.length, 0);
  });

  test("a finished build gives its zip, by digest; a failed one its log", async () => {
    const { aws, builder } = setup();
    const up = await upload(aws, builder, "crm", Buffer.from("x"));
    const ok = await builder.start("crm", up.sourceId);
    aws.finish(ok.id);
    const done = await builder.status(ok.id);
    assert.equal(done.state, "succeeded");
    assert.match(done.image!, new RegExp(`^s3://${BUCKET}/artifacts/crm/([0-9a-f]{64})\\.zip@sha256:\\1$`));
    assert.deepEqual(await builder.images("crm"), [done.image]);

    const bad = await builder.start("crm", up.sourceId);
    aws.finish(bad.id, { fail: "ERROR: failed to read dockerfile: open Dockerfile: no such file or directory" });
    const failed = await builder.status(bad.id);
    assert.equal(failed.state, "failed");
    assert.match(failed.log!, /failed to read dockerfile[\s\S]*Build failed$/);
  });

  test("a build's artifact is believed only if it's this tool's zip in this bucket, named by its own digest", async () => {
    const { aws, builder } = setup();
    const up = await upload(aws, builder, "crm", Buffer.from("x"));
    const sha = hex(32);
    for (const artifact of [
      `s3://other-bucket/artifacts/crm/${sha}.zip@sha256:${sha}`,
      `s3://${BUCKET}/artifacts/crm/${sha}.zip@sha256:${hex(32)}`,
      `s3://${BUCKET}/sources/crm/${sha}.zip@sha256:${sha}`,
      `s3://${BUCKET}/artifacts/crm/${sha}.zip`,
    ]) {
      const b = await builder.start("crm", up.sourceId);
      aws.finish(b.id, { artifact });
      assert.equal((await builder.status(b.id)).state, "failed", artifact);
    }
  });

  test("build ids are only this project's", async () => {
    const { builder } = setup();
    for (const id of ["other-project:0b0e1c39-2f5c-4a9e-9d1e-0c3c4b5a6d7e", `${PROJECT}:../x`, "", PROJECT]) {
      await assert.rejects(builder.status(id), NotFoundError, id);
      await assert.rejects(builder.log(id), NotFoundError, id);
    }
  });

  test("forgetting a tool deletes every version of its files, and nobody else's", async () => {
    const { aws, builder } = setup();
    const mine = await upload(aws, builder, "crm", Buffer.from("mine"));
    await builder.keep(mine.sourceId);
    const b = await builder.start("crm", mine.sourceId);
    aws.finish(b.id);
    const theirs = await upload(aws, builder, "crm-x", Buffer.from("theirs"));
    await builder.keep(theirs.sourceId);
    await builder.forget("crm");
    assert.deepEqual([...aws.objects.keys()].filter((k) => k.includes("/crm/")), []);
    assert.deepEqual(await builder.source(theirs.sourceId), Buffer.from("theirs"));
    await builder.forget("crm");
  });
});

describe("aws build script", () => {
  test("is valid bash", () => {
    execFileSync("bash", ["-n"], { input: BUILD_SCRIPT });
  });

  test("shuts tool code off the credentials before the tool's image builds, and packs with no network", () => {
    const lines = BUILD_SCRIPT.split("\n");
    const firewall = lines.findIndex((l) => l === "iptables -I DOCKER-USER -d 169.254.0.0/16 -j DROP");
    const build = lines.findIndex((l) => l.startsWith("docker build --platform linux/arm64 -t kuriko-tool"));
    assert.ok(firewall !== -1 && firewall < build);
    assert.doesNotMatch(BUILD_SCRIPT, /--network[= ](host|default)|--allow/);
    for (const l of lines.filter((x) => x.startsWith("docker run"))) assert.match(l, /--network none/);
  });

  test("the buildspec carries the script and packer as they are", () => {
    const spec = buildspec();
    const decoded = [...spec.matchAll(/echo ([A-Za-z0-9+/=]+) \| base64 -d \| gunzip >/g)].map((m) => gunzipSync(Buffer.from(m[1]!, "base64")).toString("utf8"));
    assert.equal(decoded.length, 2);
    assert.equal(decoded[0], BUILD_SCRIPT);
    assert.match(decoded[1]!, /export function packImage/);
    assert.match(spec, /exported-variables:\n {4}- KURIKO_ARTIFACT/);
    // CodeBuild refuses a longer buildspec; keep room for the packer to grow.
    assert.ok(spec.length < MAX_BUILDSPEC * 0.6, `the buildspec is ${spec.length} characters, near CodeBuild's ${MAX_BUILDSPEC}`);
  });
});

// Real AWS: set KURIKO_AWS_TEST_BUILD_BUCKET and KURIKO_AWS_TEST_BUILD_PROJECT (see README for the
// fixtures). Skipped otherwise. Credentials come from the signed-in AWS CLI (AWS_PROFILE).
const realBucket = process.env.KURIKO_AWS_TEST_BUILD_BUCKET;
const realProject = process.env.KURIKO_AWS_TEST_BUILD_PROJECT;
if (realBucket && realProject) {
  describe("aws builder (real)", () => {
    const builder = new AwsBuilder({ region: process.env.AWS_REGION ?? REGION, bucket: realBucket, project: realProject });
    const base = "public.ecr.aws/docker/library/node:24-slim";
    const id = (name: string) => `${name}-${hex(3)}`;
    const forgetting = (toolId: string, fn: () => Promise<unknown>) => async () => {
      try {
        await fn();
      } finally {
        await builder.forget(toolId);
      }
    };

    for (const [name, check] of [
      ["an upload takes nothing before it is used", (t: string) => builderChecks.uploadTakesNothingBefore(builder, t)],
      ["a kept source reads back exactly as uploaded", (t: string) => builderChecks.keptSourceReadsBack(builder, t)],
      ["a folder with a Dockerfile builds, by digest", (t: string) => builderChecks.buildsByDigest(builder, t, base)],
      ["a build that fails says why", (t: string) => builderChecks.failedBuildSaysWhy(builder, t)],
      ["a tool's build gets no cloud identity", (t: string) => builderChecks.buildHasNoIdentity(builder, t)],
      ["forgetting a tool removes only its own", (t: string) => builderChecks.forgetRemovesOnlyItsOwn(builder, t, base)],
    ] as const) {
      const t = id("ct");
      test(name, forgetting(t, () => check(t)));
    }

    // The contract's probe can't know CodeBuild's credentials path, so this one asks whether the
    // address answers at all: before the firewall rule, it did (404 at its root).
    const fw = id("fw");
    test("a tool's RUN step can't reach the address where CodeBuild keeps the build's credentials", forgetting(fw, async () => {
      const probe = `try { const r = await fetch("http://169.254.170.2/", { signal: AbortSignal.timeout(4000) }); console.log("REACHED " + r.status); process.exit(1); } catch { console.log("not reached"); }`;
      const b = await buildFrom(builder, fw, sourceArchive({ Dockerfile: `FROM ${base}\nCOPY p.mjs /\nRUN node /p.mjs\nCMD ["node", "/p.mjs"]\n`, "p.mjs": probe }));
      assert.equal(b.state, "succeeded", b.log);
    }));

    const pages = id("pages");
    test("a tool that's just pages, with Kuriko's own Dockerfile, packs into a zip with its server", forgetting(pages, async () => {
      const dockerfile = `# Added by Kuriko: this tool is just pages, served by kuriko-static-server.mjs.\nFROM ${base}\nWORKDIR /app\nCOPY . .\nCMD ["node", "kuriko-static-server.mjs"]\n`;
      const b = await buildFrom(builder, pages, sourceArchive({ Dockerfile: dockerfile, "kuriko-static-server.mjs": "// server\n", "index.html": "<h1>hi</h1>\n" }));
      assert.equal(b.state, "succeeded", b.log);
      const m = /^s3:\/\/[^/]+\/(artifacts\/[^@]+)@sha256:([0-9a-f]{64})$/.exec(b.image!)!;
      const zipBytes = await new S3Bucket({ bucket: realBucket, region: process.env.AWS_REGION ?? REGION, credentials: credentialSource() }).get(m[1]!);
      assert.equal(createHash("sha256").update(zipBytes!).digest("hex"), m[2], "the zip is what its name says");
      const names = zipNames(zipBytes!);
      for (const f of ["app/index.html", "app/kuriko-static-server.mjs", "app/Dockerfile", ".kuriko/launch.mjs", ".kuriko/tool.json"]) assert.ok(names.includes(f), f);
      assert.ok(!names.some((n) => n.startsWith("usr/")), "nothing of the base image");
    }));

    const py = id("py");
    test("a tool whose server isn't Node fails, saying so", forgetting(py, async () => {
      const b = await buildFrom(builder, py, sourceArchive({ Dockerfile: `FROM ${base}\nCMD ["python3", "app.py"]\n` }));
      assert.equal(b.state, "failed");
      assert.match(b.log ?? "", /On AWS a tool's server must be Node/);
    }));
  });
}
