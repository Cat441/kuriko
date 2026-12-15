import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { buildFrom, NotFoundError, runtimeChecks, sourceArchive } from "@kuriko/adapter-core";
import { AwsApiError, awsRestCall } from "./api.ts";
import { AwsBuilder } from "./builder.ts";
import { credentialSource } from "./credentials.ts";
import { AwsRuntime, type AwsRuntimeConfig } from "./runtime.ts";
import { sign, type AwsCredentials } from "./sigv4.ts";

const REGION = "eu-west-2";
const ACCOUNT = "111122223333";
const BUCKET = "acme-kuriko-tools";
const CREDS: AwsCredentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "not-a-real-secret", sessionToken: "tok" };
const hex = (n: number) => randomBytes(n).toString("hex");
const artifact = (tool: string, digest = hex(32)) => `s3://${BUCKET}/artifacts/${tool}/${digest}.zip@sha256:${digest}`;
const images = (tool: string): [string, string] => [artifact(tool), artifact(tool)];
const id = () => `t-${hex(4)}`;

interface FakeRevision {
  revisionId: string;
  state: "Pending" | "Active" | "Failed";
  stateReason: string;
  createdAt: string;
  description?: string;
  buildConfig: { codeConfig: { s3Object: { bucket: string; key: string } } };
  serviceConfig: Record<string, unknown> & { environmentVariables?: Record<string, string> };
  reads: number;
}
interface FakeEndpoint {
  endpointName: string;
  domainName: string;
  revisionWeights: { revisionId: string; weight: number }[];
  authType: string;
  autoDeploymentMode: string;
  endpointType: string;
  state: "Pending" | "Active";
  updateStatus?: "InProgress" | "Successful";
  createdAt: string;
  reads: number;
}
interface FakeFunction {
  tags: Record<string, string>;
  revisions: FakeRevision[];
  endpoints: Map<string, FakeEndpoint>;
}

/** Lambda Web Functions, as much as Kuriko uses, with its limits: 50 revisions and 10 endpoints a function. */
function fakeLambdaWeb(o: { failRevisions?: boolean } = {}) {
  const functions = new Map<string, FakeFunction>();
  const calls: { method: string; path: string; body?: unknown }[] = [];
  let clock = Date.parse("2026-12-01T00:00:00Z");
  const now = () => new Date((clock += 1000)).toISOString();
  const err = (status: number, type: string, message: string) => new Response(JSON.stringify({ message }), { status, headers: { "x-amzn-errortype": type } });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const newRevision = (fn: FakeFunction, cfg: { description?: string; buildConfig: FakeRevision["buildConfig"]; serviceConfig: FakeRevision["serviceConfig"] }) => {
    if (fn.revisions.length >= 50) return null;
    const r: FakeRevision = { revisionId: `rev-${hex(3)}`, state: "Pending", stateReason: "The revision is being activated.", createdAt: now(), ...cfg, reads: 0 };
    fn.revisions.push(r);
    return r;
  };
  const newEndpoint = (fn: FakeFunction, cfg: Omit<FakeEndpoint, "domainName" | "state" | "createdAt" | "reads" | "revisionWeights"> & { revisionWeights?: FakeEndpoint["revisionWeights"] }, rev?: FakeRevision) => {
    if (fn.endpoints.size >= 10) return null;
    const e: FakeEndpoint = { ...cfg, revisionWeights: cfg.revisionWeights ?? (rev ? [{ revisionId: rev.revisionId, weight: 100 }] : []), domainName: `${hex(8)}.54y.lambda-web.${REGION}.on.aws`, state: "Pending", createdAt: now(), reads: 0 };
    fn.endpoints.set(e.endpointName, e);
    return e;
  };
  const revisionOut = ({ reads: _r, ...r }: FakeRevision) => r;
  const endpointOut = ({ reads: _r, ...e }: FakeEndpoint) => e;

  const fetch: typeof globalThis.fetch = (async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const u = new URL(input);
    assert.equal(u.host, `lambda.${REGION}.amazonaws.com`, "only Lambda in the install's region");
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const path = decodeURIComponent(u.pathname);
    calls.push({ method, path, body });
    let m: RegExpExecArray | null;
    if ((m = /^\/2025-03-07\/tags\/arn:aws:lambda:eu-west-2:111122223333:web-function\/([^/]+)$/.exec(path))) {
      const fn = functions.get(m[1]!);
      if (!fn) return err(404, "ResourceNotFoundException", `The function ${m[1]} does not exist.`);
      // As the real API: "Tags" here, though CreateWebFunction's field is "tags".
      if (method === "GET") return json({ Tags: fn.tags });
      if (!body.Tags) return err(400, "ValidationException", "Tags is required");
      Object.assign(fn.tags, body.Tags);
      return new Response(null, { status: 204 });
    }
    if (path === "/2025-03-07/web-functions" && method === "PUT") {
      if (functions.has(body.functionName)) return err(409, "ConflictException", "exists");
      if (!body.revisionConfig || !body.endpointConfig) return err(400, "ValidationException", "The revisionConfig and endpointConfig must be specified.");
      const fn: FakeFunction = { tags: body.tags ?? {}, revisions: [], endpoints: new Map() };
      functions.set(body.functionName, fn);
      const rev = newRevision(fn, body.revisionConfig)!;
      const ep = newEndpoint(fn, body.endpointConfig, rev)!;
      return json({ functionName: body.functionName, state: "Active", revision: revisionOut(rev), endpoint: endpointOut(ep) });
    }
    if (path === "/2025-03-07/web-functions" && method === "POST") {
      return json({ functions: [...functions.keys()].map((functionName) => ({ functionName, state: "Active" })) });
    }
    if (!(m = /^\/2025-03-07\/web-functions\/([^/]+)(\/.*)?$/.exec(path))) return err(400, "ValidationException", `unknown path ${path}`);
    const name = m[1]!;
    const rest = m[2] ?? "";
    const fn = functions.get(name);
    if (!fn) return err(404, "ResourceNotFoundException", `The function ${name} does not exist.`);
    if (rest === "" && method === "DELETE") {
      functions.delete(name);
      return new Response(null, { status: 204 });
    }
    if (rest === "/revisions" && method === "POST") {
      const r = newRevision(fn, body);
      return r ? json(revisionOut(r), 201) : err(402, "ServiceQuotaExceededException", "50 revisions");
    }
    if (rest === "/list-revisions") return json({ revisions: fn.revisions.map(({ revisionId, description, state, stateReason, createdAt }) => ({ revisionId, description, state, stateReason, createdAt })) });
    if ((m = /^\/revisions\/([^/]+)$/.exec(rest))) {
      // As the real API: an id not in its form is invalid, rather than missing.
      if (!/^rev-[a-z0-9]+$/.test(m[1]!)) return err(400, "ValidationException", `Invalid revision id or ARN '${m[1]}'`);
      const r = fn.revisions.find((x) => x.revisionId === m![1]);
      if (!r) return err(404, "ResourceNotFoundException", `No revision ${m[1]}`);
      if (method === "DELETE") {
        if ([...fn.endpoints.values()].some((e) => e.revisionWeights.some((w) => w.revisionId === r.revisionId))) return err(409, "ConflictException", "serving traffic");
        fn.revisions = fn.revisions.filter((x) => x !== r);
        return new Response(null, { status: 204 });
      }
      // Active (or failed) on the second read, as a real revision takes a moment.
      if (r.state === "Pending" && ++r.reads >= 2) Object.assign(r, o.failRevisions ? { state: "Failed", stateReason: "The revision failed to start." } : { state: "Active", stateReason: "The revision is active." });
      return json(revisionOut(r));
    }
    // As the real API: an endpoint can only be pointed at an Active revision.
    const notActive = (weights: { revisionId: string }[] = []) => {
      for (const w of weights) {
        const r = fn.revisions.find((x) => x.revisionId === w.revisionId);
        if (!r) return err(400, "ValidationException", "no such revision");
        if (r.state !== "Active") return err(409, "ConflictException", `The revision ${r.revisionId} is in ${r.state} state and cannot be deployed. Only revisions in Active state can be deployed.`);
      }
      return null;
    };
    if (rest === "/endpoints" && method === "PUT") {
      const refused = notActive(body.revisionWeights);
      if (refused) return refused;
      if (fn.endpoints.has(body.endpointName)) return err(409, "ConflictException", "endpoint exists");
      const e = newEndpoint(fn, body);
      return e ? json(endpointOut(e), 201) : err(402, "ServiceQuotaExceededException", "10 endpoints");
    }
    if (rest === "/list-endpoints") return json({ endpoints: [...fn.endpoints.values()].map(endpointOut) });
    if ((m = /^\/endpoints\/([^/]+)$/.exec(rest))) {
      const e = fn.endpoints.get(m[1]!);
      if (!e) return err(404, "ResourceNotFoundException", `No endpoint ${m[1]}`);
      if (method === "DELETE") {
        fn.endpoints.delete(e.endpointName);
        return new Response(null, { status: 204 });
      }
      if (method === "PATCH") {
        const refused = notActive(body.revisionWeights);
        if (refused) return refused;
        Object.assign(e, body, { updateStatus: "InProgress", reads: 0 });
        return json(endpointOut(e));
      }
      if (++e.reads >= 2) Object.assign(e, { state: "Active", ...(e.updateStatus ? { updateStatus: "Successful" } : {}) });
      return json(endpointOut(e));
    }
    return err(400, "ValidationException", `unknown ${method} ${path}`);
  }) as typeof fetch;
  return { fetch, functions, calls };
}

function setup(cfg: Partial<AwsRuntimeConfig> = {}, fake = fakeLambdaWeb()) {
  const credentials = async () => CREDS;
  const config: AwsRuntimeConfig = {
    region: REGION,
    account: ACCOUNT,
    prefix: "kuriko",
    bucket: BUCKET,
    executionRole: `arn:aws:iam::${ACCOUNT}:role/kuriko-tools`,
    logGroup: "/kuriko/tools",
    ...cfg,
  };
  const rt = new AwsRuntime(awsRestCall(credentials, fake.fetch), credentials, config, { sleep: async () => {} });
  return { rt, ...fake, config };
}

describe("AWS runtime (Lambda Web Functions)", () => {
  test("revisions keep the contract's guarantees", async () => {
    const check = async (f: (rt: AwsRuntime, tool: string) => Promise<void>, cfg: Partial<AwsRuntimeConfig> = {}) => {
      const tool = id();
      await f(setup(cfg).rt, tool);
    };
    await check((rt, t) => runtimeChecks.deployKeepsTraffic(rt, t, images(t)));
    await check((rt, t) => runtimeChecks.promoteAndRollback(rt, t, images(t)));
    await check((rt, t) => runtimeChecks.rollbackNeedsAnEarlierRevision(rt, t, images(t)));
    await check((rt, t) => runtimeChecks.promotingUnknownFails(rt, t, images(t)));
    await check((rt, t) => runtimeChecks.oldPreviewsRetire(rt, t, images(t), 2), { previewsKept: 2 });
    await check((rt, t) => runtimeChecks.destroyRemoves(rt, t, images(t)));
  });

  test("a revision runs the build's zip with Kuriko's launcher, as the tools' role, logging to the tools' log group", async () => {
    const { rt, functions } = setup({ egressConnector: `arn:aws:lambda:${REGION}:${ACCOUNT}:network-connector:nc-1:3`, timeoutSeconds: 120 });
    const tool = id();
    const image = artifact(tool);
    const rev = await rt.deploy({ toolId: tool, image, env: { KURIKO_TOOL_ID: tool } });
    assert.equal(rev.image, image, "a revision says what it runs, exactly as the build named it");
    assert.equal((await rt.status(tool))!.revisions[0]!.image, image, "and so does status");
    const r = functions.get(`kuriko-tool-${tool}`)!.revisions[0]!;
    assert.deepEqual(r.buildConfig, { codeConfig: { s3Object: { bucket: BUCKET, key: image.slice(`s3://${BUCKET}/`.length, image.indexOf("@")) } }, runtimeConfig: { runtime: "nodejs24.x" } });
    assert.deepEqual(r.serviceConfig, {
      executionRoleArn: `arn:aws:iam::${ACCOUNT}:role/kuriko-tools`,
      timeoutSeconds: 120,
      egressNetworkConnectorArn: `arn:aws:lambda:${REGION}:${ACCOUNT}:network-connector:nc-1:3`,
      environmentVariables: { KURIKO_TOOL_ID: tool, AWS_LAMBDA_NODEJS_ENTRYPOINT: ".kuriko/launch.mjs" },
      telemetryConfig: { loggingConfig: { logGroup: "/kuriko/tools" } },
    });
  });

  test("without an egress connector, none is set (tools may reach the internet)", async () => {
    const { rt, functions } = setup();
    const tool = id();
    await rt.deploy({ toolId: tool, image: artifact(tool) });
    assert.equal("egressNetworkConnectorArn" in functions.get(`kuriko-tool-${tool}`)!.revisions[0]!.serviceConfig, false);
  });

  test("nothing deployed is live before the first promote: the function starts with a preview endpoint only, and every endpoint wants IAM", async () => {
    const { rt, functions } = setup();
    const tool = id();
    const r1 = await rt.deploy({ toolId: tool, image: artifact(tool) });
    const fn = functions.get(`kuriko-tool-${tool}`)!;
    assert.deepEqual([...fn.endpoints.keys()].map((n) => /^p-[0-9a-f]{8}$/.test(n)), [true]);
    assert.equal((await rt.status(tool))!.url, "", "no live address yet");
    assert.ok(r1.previewUrl.startsWith("https://") && r1.previewUrl.endsWith(`.lambda-web.${REGION}.on.aws`));

    const url = (await rt.promote(tool, r1.id)).url;
    assert.ok(fn.endpoints.has("live"));
    const r2 = await rt.deploy({ toolId: tool, image: artifact(tool) });
    await rt.promote(tool, r2.id);
    assert.equal((await rt.status(tool))!.url, url, "the live address never changes once made");
    for (const e of fn.endpoints.values()) {
      assert.equal(e.authType, "IamAuth", `${e.endpointName} takes signed requests only`);
      assert.equal(e.autoDeploymentMode, "Disabled", `${e.endpointName} never follows new revisions`);
      assert.equal(e.endpointType, "HomeRegion");
      assert.equal(e.revisionWeights.length, 1, `${e.endpointName} serves one revision`);
    }
    assert.equal(fn.tags["kuriko-promotions"], `${r1.id} ${r2.id}`);
  });

  test("a tool keeps its newest revisions; never deleted: one an endpoint serves, or the one rollback goes back to", async () => {
    const { rt, functions } = setup({ revisionsKept: 4, previewsKept: 1 });
    const tool = id();
    const first = await rt.deploy({ toolId: tool, image: artifact(tool) });
    await rt.promote(tool, first.id);
    const second = await rt.deploy({ toolId: tool, image: artifact(tool) });
    await rt.promote(tool, second.id);
    const later: string[] = [];
    for (let i = 0; i < 5; i++) later.push((await rt.deploy({ toolId: tool, image: artifact(tool) })).id);
    const ids = functions.get(`kuriko-tool-${tool}`)!.revisions.map((r) => r.revisionId);
    assert.ok(ids.includes(second.id), "the live revision stays");
    assert.ok(ids.includes(first.id), "the revision rollback goes back to stays");
    assert.deepEqual(ids.filter((x) => later.includes(x)), later.slice(-2), "otherwise only the newest, up to 4 in all");
    assert.equal((await rt.rollback(tool)).live?.id, first.id);
  });

  test("a tool can be deployed far more often than a function holds revisions", async () => {
    const { rt } = setup({ previewsKept: 3 });
    const tool = id();
    await rt.promote(tool, (await rt.deploy({ toolId: tool, image: artifact(tool) })).id);
    for (let i = 0; i < 60; i++) await rt.deploy({ toolId: tool, image: artifact(tool) });
    const s = (await rt.status(tool))!;
    assert.equal(s.revisions.length, 40);
    assert.equal(s.revisions.filter((r) => r.previewUrl).length, 3);
  });

  test("a deploy runs only this tool's own build, from the install's bucket; its settings can't touch Lambda's", async () => {
    const { rt, functions } = setup();
    const tool = id();
    const d = hex(32);
    for (const image of [
      artifact("someone-else"),
      `s3://other-bucket/artifacts/${tool}/${d}.zip@sha256:${d}`,
      `s3://${BUCKET}/artifacts/${tool}/${d}.zip@sha256:${hex(32)}`,
      `s3://${BUCKET}/sources/${tool}/${d}.zip@sha256:${d}`,
      `europe-docker.pkg.dev/p/r/${tool}@sha256:${d}`,
    ])
      await assert.rejects(rt.deploy({ toolId: tool, image }), /build/, image);
    for (const k of ["AWS_LAMBDA_NODEJS_ENTRYPOINT", "AWS_ACCESS_KEY_ID", "NODE_OPTIONS", "PORT", "LAMBDA_TASK_ROOT", "bad name"])
      await assert.rejects(rt.deploy({ toolId: tool, image: artifact(tool), env: { [k]: "x" } }), /can't set/, k);
    assert.equal(functions.size, 0, "nothing was made");
  });

  test("a revision that fails says why, and nothing is promoted", async () => {
    const { rt } = setup({}, fakeLambdaWeb({ failRevisions: true }));
    const tool = id();
    await assert.rejects(rt.deploy({ toolId: tool, image: artifact(tool) }), /failed: The revision failed to start/);
    assert.equal((await rt.status(tool))!.live, null);
  });

  test("a function that isn't this tool's (by its tag) is never touched", async () => {
    const { rt, functions } = setup();
    const tool = id();
    await rt.deploy({ toolId: tool, image: artifact(tool) });
    functions.get(`kuriko-tool-${tool}`)!.tags["kuriko-tool"] = "another";
    await assert.rejects(rt.status(tool), /isn't Kuriko's function/);
    await assert.rejects(rt.deploy({ toolId: tool, image: artifact(tool) }), /isn't Kuriko's function/);
    await assert.rejects(rt.destroy(tool), /isn't Kuriko's function/);
    assert.ok(functions.has(`kuriko-tool-${tool}`));
  });

  test("tool ids map to function names one to one; nothing else is accepted", () => {
    const { rt } = setup();
    assert.equal(rt.functionName("crm"), "kuriko-tool-crm");
    assert.equal(rt.functionName("a".repeat(40)), `kuriko-tool-${"a".repeat(40)}`);
    for (const bad of ["", "CRM", "a/b", "-a", "a-", "a".repeat(41), "../x"]) assert.throws(() => rt.functionName(bad), /lowercase slug/, bad);
  });

  test("configuration that would reach outside the install is refused", () => {
    const base = { region: REGION, account: ACCOUNT, prefix: "kuriko", bucket: BUCKET, executionRole: `arn:aws:iam::${ACCOUNT}:role/kuriko-tools`, logGroup: "/kuriko/tools" };
    const make = (c: Partial<AwsRuntimeConfig>) => new AwsRuntime(awsRestCall(async () => CREDS), async () => CREDS, { ...base, ...c });
    assert.throws(() => make({ executionRole: "arn:aws:iam::999999999999:role/kuriko-tools" }), /install's account/);
    assert.throws(() => make({ egressConnector: `arn:aws:lambda:us-east-1:${ACCOUNT}:network-connector:nc-1:1` }), /install's account and region/);
    assert.throws(() => make({ egressConnector: `arn:aws:lambda:${REGION}:${ACCOUNT}:network-connector:nc-1` }), /versioned/);
    assert.throws(() => make({ timeoutSeconds: 901 }), /3 to 900/);
    assert.throws(() => make({ prefix: "Kuriko" }), /prefix/);
    assert.throws(() => make({ logGroup: "aws/lambda" }), /log group/);
    assert.doesNotThrow(() => make({}));
  });

  describe("invoke headers", () => {
    test("sign exactly this call to this install's tool, with an unsigned body so it can stream", async () => {
      const { rt } = setup();
      const tool = id();
      const rev = await rt.deploy({ toolId: tool, image: artifact(tool) });
      const url = `${rev.previewUrl}/t/${tool}/api/rows/7?b=two%20words&a=1`;
      const h = await rt.invokeHeaders({ method: "POST", url });
      assert.equal(h["x-amz-content-sha256"], "UNSIGNED-PAYLOAD");
      assert.equal(h["x-amz-security-token"], "tok");
      assert.match(h.authorization!, new RegExp(`^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/\\d{8}/${REGION}/lambda/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$`));
      // The same signature as signing that method, path and query ourselves: so it's good for this call only.
      const u = new URL(url);
      const now = new Date(`${h["x-amz-date"]!.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z")}`);
      const again = sign({ method: "POST", host: u.host, path: u.pathname, query: u.search.slice(1), payloadHash: "UNSIGNED-PAYLOAD" }, CREDS, { region: REGION, service: "lambda", contentSha256Header: true, now });
      assert.equal(h.authorization, again.headers.authorization);
      const other = sign({ method: "GET", host: u.host, path: u.pathname, query: u.search.slice(1), payloadHash: "UNSIGNED-PAYLOAD" }, CREDS, { region: REGION, service: "lambda", contentSha256Header: true, now });
      assert.notEqual(h.authorization, other.headers.authorization, "a GET needs its own signature");
    });

    test("only this install's tools' endpoints get a signature", async () => {
      const { rt } = setup();
      const tool = id();
      const rev = await rt.deploy({ toolId: tool, image: artifact(tool) });
      const host = new URL(rev.previewUrl).host;
      for (const url of [
        `http://${host}/`,
        `https://${host}:8443/`,
        `https://abc.54y.lambda-web.us-east-1.on.aws/`,
        `https://lambda.${REGION}.amazonaws.com/2025-03-07/web-functions`,
        `https://someone-elses.54y.lambda-web.${REGION}.on.aws/`,
        `https://${host}.evil.example/`,
      ])
        await assert.rejects(rt.invokeHeaders({ method: "GET", url }), /Not/, url);
    });

    test("a gateway that has just started learns its tools' endpoints, once however many ask", async () => {
      const fake = fakeLambdaWeb();
      const tool = id();
      const before = setup({}, fake);
      const url = (await before.rt.promote(tool, (await before.rt.deploy({ toolId: tool, image: artifact(tool) })).id)).url;
      const after = setup({}, fake);
      const listed = () => fake.calls.filter((c) => c.method === "POST" && c.path === "/2025-03-07/web-functions").length;
      const was = listed();
      await Promise.all([1, 2, 3].map(() => after.rt.invokeHeaders({ method: "GET", url: `${url}/t/${tool}/` })));
      assert.equal(listed() - was, 1);
      await assert.rejects(after.rt.invokeHeaders({ method: "GET", url: `https://unknown.54y.lambda-web.${REGION}.on.aws/` }), /Not one of/);
      assert.equal(listed() - was, 1, "an unknown address doesn't make it list everything again straight away");
    });
  });

  test("Lambda's errors come back by type; a missing tool is NotFound", async () => {
    const { rt } = setup();
    assert.equal(await rt.status(id()), null);
    await assert.rejects(rt.promote(id(), "rev-x"), NotFoundError);
    const tool = id();
    await rt.deploy({ toolId: tool, image: artifact(tool) });
    await assert.rejects(rt.promote(tool, "rev/../x"), NotFoundError);
    const call = awsRestCall(async () => CREDS, (async () => new Response(JSON.stringify({ message: "slow down" }), { status: 429, headers: { "x-amzn-errortype": "ThrottlingException:http://internal" } })) as typeof fetch);
    await assert.rejects(call("lambda", REGION, "GET", "/2025-03-07/web-functions/x"), (e: unknown) => e instanceof AwsApiError && e.type === "ThrottlingException" && e.status === 429);
    await assert.rejects(call("lambda", REGION, "GET", "/x y"), /Not a path/);
    await assert.rejects(call("lambda", "evil.example/", "GET", "/"), /Not an AWS region/);
  });
});

// Real AWS: the builder's bucket and project (as builder.test.ts), plus the tools' role, log group and,
// for the shut-in check with no internet, an egress connector (see README for making them all).
const real = {
  bucket: process.env.KURIKO_AWS_TEST_BUILD_BUCKET,
  project: process.env.KURIKO_AWS_TEST_BUILD_PROJECT,
  role: process.env.KURIKO_AWS_TEST_TOOL_ROLE,
  logGroup: process.env.KURIKO_AWS_TEST_TOOL_LOGS,
  connector: process.env.KURIKO_AWS_TEST_EGRESS_CONNECTOR,
};
if (real.bucket && real.project && real.role && real.logGroup) {
  describe("aws runtime (real)", () => {
    const region = process.env.AWS_REGION ?? REGION;
    const account = /^arn:aws:iam::(\d{12}):/.exec(real.role!)?.[1] ?? "";
    const credentials = credentialSource();
    const builder = new AwsBuilder({ region, bucket: real.bucket!, project: real.project! });
    const runtime = (egressConnector?: string) =>
      new AwsRuntime(awsRestCall(credentials), credentials, { region, account, prefix: "kuriko-test", bucket: real.bucket!, executionRole: real.role!, logGroup: real.logGroup!, ...(egressConnector ? { egressConnector } : {}) });
    const rt = runtime();
    const tool = `rt-${hex(3)}`;
    const done = async (t: string) => {
      await rt.destroy(t).catch(() => {});
      await builder.forget(t).catch(() => {});
    };

    test("revisions keep the contract's guarantees, running real builds", async () => {
      try {
        const built = async (v: string) => {
          const b = await buildFrom(builder, tool, sourceArchive({ Dockerfile: "FROM node:24-slim\nCOPY s.mjs /\nCMD [\"node\", \"/s.mjs\"]\n", "s.mjs": `import { createServer } from "node:http"; createServer((q, r) => r.end("${v}")).listen(Number(process.env.PORT));\n` }));
          assert.equal(b.state, "succeeded", b.log);
          return b.image!;
        };
        const images: [string, string] = [await built("a"), await built("b")];
        for (const check of [runtimeChecks.deployKeepsTraffic, runtimeChecks.promoteAndRollback, runtimeChecks.rollbackNeedsAnEarlierRevision, runtimeChecks.promotingUnknownFails]) {
          await check(rt, tool, images);
          await rt.destroy(tool);
        }
        await runtimeChecks.oldPreviewsRetire(rt, tool, images, 3);
        await rt.destroy(tool);
        await runtimeChecks.destroyRemoves(rt, tool, images);
      } finally {
        await done(tool);
      }
    });

    const serving = `${tool}-s`;
    test("a real tool serves only Kuriko, on its previews and live address, following promote and rollback", async () => {
      try {
        await runtimeChecks.servesOnlyKuriko(rt, builder, serving);
      } finally {
        await done(serving);
      }
    });

    const open = `${tool}-o`;
    test("a running tool reaches no credentials that work (it may reach the internet: no egress connector)", async () => {
      try {
        await runtimeChecks.runningToolIsShutIn(rt, builder, open, { internet: false });
      } finally {
        await done(open);
      }
    });

    const shut = `${tool}-x`;
    test("behind the egress connector, a running tool reaches nothing at all", { skip: !real.connector && "set KURIKO_AWS_TEST_EGRESS_CONNECTOR" }, async () => {
      try {
        await runtimeChecks.runningToolIsShutIn(runtime(real.connector), builder, shut, { internet: true });
      } finally {
        await done(shut);
      }
    });
  });
}
