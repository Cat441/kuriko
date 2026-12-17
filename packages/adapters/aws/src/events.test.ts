import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { EventRefusedError, putUpload, sourceArchive, type DeployEvent } from "@kuriko/adapter-core";
import { AwsBuilder } from "./builder.ts";
import { AwsDeployEvents } from "./events.ts";

const REGION = "eu-west-2";
const ACCOUNT = "111122223333";
const BUCKET = "acme-kuriko-tools";
const PROJECT = "kuriko-tool-builds";
const KEY = randomBytes(32).toString("base64url");
const events = (key = KEY) => new AwsDeployEvents({ region: REGION, account: ACCOUNT, bucket: BUCKET, project: PROJECT, key: async () => key });

/** S3's "Object Created", as EventBridge delivers it. */
const uploaded = (key: string, o: { bucket?: string; account?: string } = {}) => ({
  version: "0",
  id: randomUUID(),
  "detail-type": "Object Created",
  source: "aws.s3",
  account: o.account ?? ACCOUNT,
  time: "2026-12-13T15:00:00Z",
  region: REGION,
  resources: [`arn:aws:s3:::${o.bucket ?? BUCKET}`],
  detail: { version: "0", bucket: { name: o.bucket ?? BUCKET }, object: { key, size: 2048, etag: "abc", "version-id": "v1", sequencer: "00" }, "request-id": "R", requester: ACCOUNT, reason: "PutObject" },
});
/** CodeBuild's "Build State Change", as EventBridge delivers it. */
const built = (uuid: string, status = "SUCCEEDED", o: { project?: string; account?: string } = {}) => ({
  version: "0",
  id: randomUUID(),
  "detail-type": "CodeBuild Build State Change",
  source: "aws.codebuild",
  account: o.account ?? ACCOUNT,
  time: "2026-12-13T15:01:00Z",
  region: REGION,
  resources: [`arn:aws:codebuild:${REGION}:${o.account ?? ACCOUNT}:build/${o.project ?? PROJECT}:${uuid}`],
  detail: {
    "build-status": status,
    "project-name": o.project ?? PROJECT,
    "build-id": `arn:aws:codebuild:${REGION}:${o.account ?? ACCOUNT}:build/${o.project ?? PROJECT}:${uuid}`,
    "additional-information": {},
    "current-phase": "COMPLETED",
    version: "1",
  },
});
const call = (body: unknown, o: { authorization?: string; path?: string } = {}) => {
  let reads = 0;
  return {
    call: { path: o.path ?? "/hooks/aws", authorization: "authorization" in o ? o.authorization : `Bearer ${KEY}`, audience: "https://kuriko.acme.com/hooks", body: async () => (reads++, body) },
    reads: () => reads,
  };
};

describe("AWS deploy events", () => {
  test("an upload to the tools' sources is the upload a deploy waits for", async () => {
    const key = `sources/crm/${"ab".repeat(8)}.tgz`;
    assert.deepEqual(await events().read(call(uploaded(key)).call), { source: key });
  });

  test("a finished build of Kuriko's project is the build a deploy waits for, by the builder's own id", async () => {
    const uuid = randomUUID();
    for (const status of ["SUCCEEDED", "FAILED", "FAULT", "STOPPED", "TIMED_OUT"]) assert.deepEqual(await events().read(call(built(uuid, status)).call), { build: `${PROJECT}:${uuid}` }, status);
    assert.equal(await events().read(call(built(uuid, "IN_PROGRESS")).call), null, "a build still running is nothing to look at yet");
  });

  test("a call without the key, or with another, is refused before its body is read", async () => {
    for (const authorization of [undefined, "", "Bearer", `Basic ${KEY}`, `Bearer ${KEY}x`, `Bearer ${KEY.slice(1)}`, `Bearer ${randomBytes(32).toString("base64url")}`]) {
      const c = call(uploaded(`sources/crm/${"ab".repeat(8)}.tgz`), { authorization });
      await assert.rejects(events().read(c.call), EventRefusedError, String(authorization));
      assert.equal(c.reads(), 0, `${authorization}: body not read`);
    }
  });

  test("a missing or short key refuses everything, rather than make the check easy to pass", async () => {
    for (const key of ["short", "x".repeat(31)]) await assert.rejects(events(key).read(call(uploaded(`sources/crm/${"ab".repeat(8)}.tgz`), { authorization: `Bearer ${key}` }).call), /too short/);
  });

  test("anything that isn't this install's upload or build is answered with nothing", async () => {
    const src = `sources/crm/${"ab".repeat(8)}.tgz`;
    const uuid = randomUUID();
    for (const [what, body] of [
      ["another bucket", uploaded(src, { bucket: "someone-else" })],
      ["another account", uploaded(src, { account: "999999999999" })],
      ["a kept source", uploaded(`kept/crm/${"ab".repeat(8)}.tgz`)],
      ["a built zip", uploaded(`artifacts/crm/${"a".repeat(64)}.zip`)],
      ["a key that isn't a source", uploaded("sources/../x.tgz")],
      ["another project", built(uuid, "SUCCEEDED", { project: "theirs" })],
      ["another account's build", built(uuid, "SUCCEEDED", { account: "999999999999" })],
      ["another kind of event", { ...uploaded(src), "detail-type": "Object Deleted" }],
      ["not an event", "hello"],
      ["nothing", null],
    ] as const)
      assert.equal(await events().read(call(body).call), null, what);
    assert.equal(await events().read(call(uploaded(src), { path: "/hooks/cloud-build" }).call), null, "another hook");
  });

  test("a build id that isn't the project's own shape is ignored", async () => {
    const e = built(randomUUID());
    e.detail["build-id"] = `arn:aws:codebuild:${REGION}:${ACCOUNT}:build/${PROJECT}:not-a-uuid`;
    assert.equal(await events().read(call(e).call), null);
  });

  test("configuration is checked", () => {
    const base = { region: REGION, account: ACCOUNT, bucket: BUCKET, project: PROJECT, key: async () => KEY };
    assert.throws(() => new AwsDeployEvents({ ...base, region: "x" }), /region/);
    assert.throws(() => new AwsDeployEvents({ ...base, account: "1" }), /account/);
    assert.throws(() => new AwsDeployEvents({ ...base, project: "" }), /required/);
  });
});

// Real AWS: the builder's bucket (sending its events to EventBridge) and project, EventBridge's rules and
// API destination, and a receiver standing in for the gateway's /hooks (see README).
const real = {
  account: process.env.KURIKO_AWS_TEST_ACCOUNT,
  bucket: process.env.KURIKO_AWS_TEST_BUILD_BUCKET,
  project: process.env.KURIKO_AWS_TEST_BUILD_PROJECT,
  receiver: process.env.KURIKO_AWS_TEST_EVENTS_RECEIVER,
  receiverKey: process.env.KURIKO_AWS_TEST_EVENTS_RECEIVER_KEY,
  key: process.env.KURIKO_AWS_TEST_EVENTS_KEY,
};
if (real.account && real.bucket && real.project && real.receiver && real.receiverKey && real.key) {
  describe("aws deploy events (real)", () => {
    const region = process.env.AWS_REGION ?? REGION;
    test("an upload and a finished build reach the gateway's hooks, with the key, and read as the deploy's own", async () => {
      const builder = new AwsBuilder({ region, bucket: real.bucket!, project: real.project! });
      const ev = new AwsDeployEvents({ region, account: real.account!, bucket: real.bucket!, project: real.project!, key: async () => real.key! });
      const tool = `ev-${randomBytes(3).toString("hex")}`;
      try {
        const up = await builder.createUpload(tool);
        await putUpload(up, sourceArchive({ Dockerfile: "FROM node:24-slim\nCOPY s.mjs /\nCMD [\"node\", \"/s.mjs\"]\n", "s.mjs": "console.log(1)\n" }));
        const build = await builder.start(tool, up.sourceId);
        const want: DeployEvent[] = [{ source: up.sourceId }, { build: build.id }];
        const got: DeployEvent[] = [];
        let refused = 0;
        for (const deadline = Date.now() + 900_000; Date.now() < deadline && !want.every((w) => got.some((g) => JSON.stringify(g) === JSON.stringify(w))); ) {
          // The receiver may run in two environments, each with its own record: asked often, both answer.
          const seen = (await (await fetch(`${real.receiver}/seen`, { headers: { "x-receiver-key": real.receiverKey! } })).json()) as { authorization: string | null; body: string }[];
          for (const s of seen) {
            try {
              const e = await ev.read({ path: "/hooks/aws", authorization: s.authorization ?? undefined, audience: "", body: async () => JSON.parse(s.body) });
              if (e && !got.some((g) => JSON.stringify(g) === JSON.stringify(e))) got.push(e);
            } catch (err) {
              if (!(err instanceof EventRefusedError)) throw err;
              refused++;
            }
          }
          await new Promise((r) => setTimeout(r, 5000));
        }
        for (const w of want) assert.ok(got.some((g) => JSON.stringify(g) === JSON.stringify(w)), `${JSON.stringify(w)} arrived (got ${JSON.stringify(got)}; ${refused} refused)`);
      } finally {
        await builder.forget(tool).catch(() => {});
      }
    });
  });
}
