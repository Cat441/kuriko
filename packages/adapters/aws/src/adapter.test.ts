import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createAwsAdapter, fromEnv, FRONT_DOOR, type AwsAdapterConfig } from "./index.ts";

const ACCOUNT = "111122223333";

/** Every setting the install's Terraform gives the gateway on AWS. */
const SETTINGS = {
  KURIKO_AWS_REGION: "eu-west-2",
  KURIKO_AWS_ACCOUNT: ACCOUNT,
  KURIKO_AWS_PREFIX: "kuriko",
  KURIKO_AWS_BUCKET: "acme-kuriko-tools",
  KURIKO_AWS_BUILD_PROJECT: "kuriko-tool-builds",
  KURIKO_AWS_TOOLS_ROLE: `arn:aws:iam::${ACCOUNT}:role/kuriko-tools`,
  KURIKO_AWS_TOOLS_LOG_GROUP: "/kuriko/tools",
  KURIKO_AWS_KMS_KEY: `arn:aws:kms:eu-west-2:${ACCOUNT}:key/00000000-0000-0000-0000-000000000000`,
  KURIKO_AWS_EVENTS_KEY_SECRET: "kuriko-events-key",
  KURIKO_AWS_TOOLS_DOMAIN: "acme-tools.com",
  PUBLIC_URL: "https://kuriko.acme.com",
};
/** Credentials as Lambda gives them, so nothing reaches for the AWS CLI. */
const CREDENTIALS = { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "secret" };

describe("aws adapter (offline)", () => {
  test("the gateway's settings make the whole adapter, behind the front door; a missing one is named", () => {
    const adapter = fromEnv({ ...SETTINGS, ...CREDENTIALS });
    assert.equal(adapter.name, "aws");
    for (const part of ["runtime", "builder", "secrets", "keys", "addresses", "events"] as const) assert.ok(adapter[part], part);
    assert.equal(adapter.bigquery, undefined, "BigQuery's identity is Google Cloud's alone");
    assert.deepEqual(adapter.frontDoor, FRONT_DOOR, "on AWS the gateway is only ever reached through CloudFront");
    assert.match(adapter.addresses.origin(SETTINGS.PUBLIC_URL, "t-0a1b2c3d"), /^https:\/\/t-0a1b2c3d\.acme-tools\.com$/);
    assert.equal(adapter.secrets.ref("kuriko-auth-secret").id, "kuriko-auth-secret");
    for (const name of Object.keys(SETTINGS)) {
      const { [name as keyof typeof SETTINGS]: _, ...without } = SETTINGS;
      assert.throws(() => fromEnv({ ...without, ...CREDENTIALS }), new RegExp(`Missing required env var ${name}`), name);
    }
  });

  test("a setting that's there but wrong stops the gateway at start, saying which", () => {
    for (const [name, value, message] of [
      ["KURIKO_AWS_REGION", "x", /region/],
      ["KURIKO_AWS_ACCOUNT", "1", /account/],
      ["KURIKO_AWS_TOOLS_DOMAIN", "tools.acme.com", /same site as the gateway/],
      ["KURIKO_AWS_TOOLS_DOMAIN", "co.uk", /public suffix/],
      ["PUBLIC_URL", "http://kuriko.acme.com", /must be https/],
    ] as const)
      assert.throws(() => fromEnv({ ...SETTINGS, ...CREDENTIALS, [name]: value }), message, `${name}=${value}`);
  });

  test("the front door's names are plain x- headers, and the ones the CloudFront Function in the README writes", async () => {
    for (const h of [FRONT_DOOR.hostHeader, FRONT_DOOR.authorizationHeader]) assert.match(h, /^x-[a-z0-9-]+$/);
    const { readFile } = await import("node:fs/promises");
    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
    for (const h of [FRONT_DOOR.hostHeader, FRONT_DOOR.authorizationHeader]) assert.ok(readme.includes(`headers['${h}']`), `the README's function sets ${h}`);
  });

  test("the events key comes from Secrets Manager at each call, so a rotated key works without a restart", async () => {
    let key = "a".repeat(40);
    let reads = 0;
    const cfg: AwsAdapterConfig = {
      region: "eu-west-2", account: ACCOUNT, prefix: "kuriko", bucket: "acme-kuriko-tools", buildProject: "kuriko-tool-builds",
      toolsRole: SETTINGS.KURIKO_AWS_TOOLS_ROLE, toolsLogGroup: "/kuriko/tools", kmsKey: SETTINGS.KURIKO_AWS_KMS_KEY,
      eventsKeySecret: "kuriko-events-key", toolsDomain: "acme-tools.com", gatewayUrl: SETTINGS.PUBLIC_URL,
      credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" }),
      fetch: (async (_url: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { SecretId?: string };
        assert.equal(body.SecretId, "kuriko-events-key", "only the events key's secret is read");
        reads++;
        return Response.json({ SecretString: key });
      }) as typeof fetch,
    };
    const events = createAwsAdapter(cfg).events!;
    const ask = (k: string) => events.read({ path: "/hooks/aws", authorization: `Bearer ${k}`, audience: "", body: async () => null });
    assert.equal(await ask("a".repeat(40)), null, "the right key: let in (an empty body is nothing to do)");
    key = "b".repeat(40);
    await assert.rejects(ask("a".repeat(40)), /wrong key/, "the old key, once rotated, is refused");
    assert.equal(await ask("b".repeat(40)), null);
    assert.equal(reads, 3);
  });
});

// Real AWS: the whole adapter contract through createAwsAdapter, from wherever this runs (tools' endpoints
// take signed requests from anywhere). It needs every fixture in the README's "Against real AWS" sections:
// the KMS key and contract secret, the bucket and build project, the tools' role and log groups, and the
// egress connector (every cloud must keep tools off the internet). Skipped otherwise.
const real = {
  account: process.env.KURIKO_AWS_TEST_ACCOUNT,
  kmsKey: process.env.KURIKO_AWS_TEST_KMS_KEY,
  bucket: process.env.KURIKO_AWS_TEST_BUILD_BUCKET,
  project: process.env.KURIKO_AWS_TEST_BUILD_PROJECT,
  role: process.env.KURIKO_AWS_TEST_TOOL_ROLE,
  logs: process.env.KURIKO_AWS_TEST_TOOL_LOGS,
  egress: process.env.KURIKO_AWS_TEST_EGRESS_CONNECTOR,
};
if (Object.values(real).every(Boolean)) {
  const { after } = await import("node:test");
  const { buildFrom, runAdapterContract, sourceArchive } = await import("@kuriko/adapter-core");
  const { credentialSource } = await import("./credentials.ts");
  const { S3Bucket } = await import("./s3.ts");
  const region = process.env.AWS_REGION ?? "eu-west-2";
  const credentials = credentialSource(process.env);
  const gatewayUrl = "https://kuriko.acme.com";
  const adapter = createAwsAdapter({
    region, account: real.account!, prefix: "kuriko-test", bucket: real.bucket!, buildProject: real.project!,
    toolsRole: real.role!, toolsLogGroup: real.logs!, egressConnector: real.egress!, kmsKey: real.kmsKey!,
    eventsKeySecret: "kuriko-contract-secret", toolsDomain: "acme-tools.com", gatewayUrl,
    previewsKept: 2, // each deploy is a real revision and endpoint: keep the run short
    credentials,
  });
  const s3 = new S3Bucket({ bucket: real.bucket!, region, credentials });
  const base = "public.ecr.aws/docker/library/node:24-slim";
  const serving = (version: string) => `import { createServer } from "node:http";\ncreateServer((req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: ${JSON.stringify(version)}, tool: true }))).listen(Number(process.env.PORT));\n`;
  const build = async (server: string) => {
    const b = await buildFrom(adapter.builder, "contract-images", sourceArchive({ Dockerfile: `FROM ${base}\nCOPY server.mjs /\nCMD ["node", "/server.mjs"]\n`, "server.mjs": server }));
    assert.equal(b.state, "succeeded", b.log);
    return b.image!;
  };
  // Two zips every check can run, built once. A zip belongs to one tool (the runtime refuses another's,
  // and forgetting a tool deletes its zips), so each test gets copies under its own tool's prefix.
  let images: Promise<[string, string]> | undefined;
  const imagesOnce = () => (images ??= (async () => [await build(serving("a")), await build(serving("b"))] as [string, string])());
  after(() => adapter.builder.forget("contract-images").catch(() => {}));
  const asTool = async (image: string, toolId: string) => {
    const key = /^s3:\/\/[^/]+\/(artifacts\/contract-images\/[0-9a-f]{64}\.zip)@/.exec(image)![1]!;
    const to = key.replace("/contract-images/", `/${toolId}/`);
    await s3.copyNew(key, to);
    return image.replace(key, to);
  };

  runAdapterContract("aws", async (toolId) => {
    const [a, b] = await imagesOnce();
    return {
      adapter,
      previewsKept: 2,
      gatewayUrl,
      baseImage: base,
      secret: { ref: adapter.secrets.ref("kuriko-contract-secret"), value: "contract-secret-value" },
      images: [await asTool(a, toolId), await asTool(b, toolId)],
    };
  });
}
