import { test } from "node:test";
import assert from "node:assert/strict";
import { AwsJobRun } from "./job-run.ts";

const METADATA = "http://169.254.170.2/v4/0123abcd-task";
const env = { KURIKO_AWS_REGION: "eu-west-2", KURIKO_AWS_ACCOUNT: "111122223333", ECS_CONTAINER_METADATA_URI_V4: METADATA };
const MINE = "arn:aws:ecs:eu-west-2:111122223333:task/kuriko/0123456789abcdef0123456789abcdef";
const OTHER = "arn:aws:ecs:eu-west-2:111122223333:task/kuriko/fedcba9876543210fedcba9876543210";
const ANA = "arn:aws:sts::111122223333:assumed-role/AWSReservedSSO_Admin_abc/ana@acme.com";
const OPS = "arn:aws:sts::111122223333:assumed-role/github-deploy/ci";

const runTask = (who: string, taskArn: string, extra: object = {}) => ({
  CloudTrailEvent: JSON.stringify({ eventSource: "ecs.amazonaws.com", eventName: "RunTask", userIdentity: { type: "AssumedRole", arn: who }, responseElements: { tasks: [{ taskArn }] }, ...extra }),
});

/** AWS's answers, in order: the task's metadata, then CloudTrail's pages. Each is JSON, or [status, error type]. */
const aws = (...answers: (object | [number, string])[]) => {
  const calls: { url: string; target?: string; body?: Record<string, unknown> }[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({ url: String(url), target: headers.get("x-amz-target") ?? undefined, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const a = answers.shift();
    if (a === undefined) throw new Error(`unexpected call: ${url}`);
    return Array.isArray(a) ? new Response(JSON.stringify({ __type: a[1], message: "no" }), { status: a[0] }) : Response.json(a);
  }) as typeof globalThis.fetch;
  const waited: number[] = [];
  const run = (e: Record<string, string> = env) => new AwsJobRun({ env: e, fetch, credentials: async () => ({ accessKeyId: "AKID", secretAccessKey: "secret" }), wait: async (ms) => void waited.push(ms) });
  return { calls, run, waited };
};
const metadata = { TaskARN: MINE, PullStartedAt: "2026-12-14T12:00:00Z" };

test("who started it is the caller of the RunTask that made this very task", async () => {
  const a = aws(metadata, { Events: [runTask(OPS, OTHER), runTask(ANA, MINE)] });
  assert.equal(await a.run().startedBy(), ANA);
  assert.equal(a.calls[0]!.url, `${METADATA}/task`);
  assert.equal(a.calls[1]!.url, "https://cloudtrail.eu-west-2.amazonaws.com/");
  assert.equal(a.calls[1]!.target, "com.amazonaws.cloudtrail.v20131101.CloudTrail_20131101.LookupEvents");
  assert.deepEqual(a.calls[1]!.body, {
    LookupAttributes: [{ AttributeKey: "EventName", AttributeValue: "RunTask" }],
    StartTime: Date.parse("2026-12-14T11:45:00Z") / 1000,
    MaxResults: 50,
  });
});

test("someone else starting another run at the same moment isn't mistaken for this one's", async () => {
  const both = { CloudTrailEvent: JSON.stringify({ eventSource: "ecs.amazonaws.com", eventName: "RunTask", userIdentity: { arn: OPS }, responseElements: { tasks: [{ taskArn: OTHER }] } }) };
  const a = aws(metadata, { Events: [both, runTask(ANA, MINE), runTask(OPS, OTHER)] });
  assert.equal(await a.run().startedBy(), ANA);
});

test("a failed call, another service's event, or one that isn't JSON is ignored", async () => {
  const a = aws(metadata, {
    Events: [runTask(OPS, MINE, { errorCode: "AccessDeniedException" }), runTask(OPS, MINE, { eventSource: "evil.example.com" }), { CloudTrailEvent: "not json" }, runTask(ANA, MINE)],
  });
  assert.equal(await a.run().startedBy(), ANA);
});

test("pages are followed, and CloudTrail not having caught up yet is waited for", async () => {
  const a = aws(metadata, { Events: [] }, { Events: [runTask(OPS, OTHER)], NextToken: "page-2" }, { Events: [runTask(ANA, MINE)] });
  assert.equal(await a.run().startedBy(), ANA);
  assert.deepEqual(a.waited, [30_000]);
  assert.equal(a.calls[3]!.body!.NextToken, "page-2");
});

test("no record at all, after twenty minutes, is an error", async () => {
  const a = aws(metadata, ...Array.from({ length: 40 }, () => ({ Events: [] })));
  await assert.rejects(a.run().startedBy(), /CloudTrail has no record of who started this run/);
  assert.equal(a.waited.length, 39);
});

test("throttling and a brand new grant are waited for; a missing grant is an error", async () => {
  assert.equal(await aws(metadata, [400, "ThrottlingException"], [400, "AccessDeniedException"], { Events: [runTask(ANA, MINE)] }).run().startedBy(), ANA);
  await assert.rejects(aws(metadata, ...Array.from({ length: 4 }, (): [number, string] => [400, "AccessDeniedException"])).run().startedBy(), /AccessDeniedException/);
});

test("a RunTask with no caller's ARN is an error, not a guess", async () => {
  const a = aws(metadata, { Events: [{ CloudTrailEvent: JSON.stringify({ eventSource: "ecs.amazonaws.com", eventName: "RunTask", userIdentity: {}, responseElements: { tasks: [{ taskArn: MINE }] } }) }] });
  await assert.rejects(a.run().startedBy(), /not who made it/);
});

test("not an ECS task, or not set up by the module, is an error before CloudTrail is asked", async () => {
  await assert.rejects(aws().run({ ...env, ECS_CONTAINER_METADATA_URI_V4: "" }).startedBy(), /isn't running as an ECS task/);
  await assert.rejects(aws().run({ ...env, ECS_CONTAINER_METADATA_URI_V4: "http://evil.example.com/v4/x" }).startedBy(), /isn't running as an ECS task/);
  await assert.rejects(aws().run({ ...env, KURIKO_AWS_REGION: "" }).startedBy(), /KURIKO_AWS_REGION/);
  await assert.rejects(aws().run({ ...env, KURIKO_AWS_ACCOUNT: "acme" }).startedBy(), /KURIKO_AWS_ACCOUNT/);
  await assert.rejects(aws({ TaskARN: "task-1" }).run().startedBy(), /no task ARN/);
});

test("the secret store is this account and region's Secrets Manager, up to a secret's name", async () => {
  assert.equal(await aws().run().secretStore(), "arn:aws:secretsmanager:eu-west-2:111122223333:secret:");
});
