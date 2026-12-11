import { test } from "node:test";
import assert from "node:assert/strict";
import { AzureJobRun } from "./job-run.ts";

const JOB = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/kuriko/providers/Microsoft.App/jobs/kuriko-migrate";
const env = { KURIKO_AZURE_JOB: JOB, KURIKO_AZURE_KEY_VAULT: "https://acme-kv.vault.azure.net/", CONTAINER_APP_JOB_EXECUTION_NAME: "kuriko-migrate-abc12" };
const start = (caller: string) => ({ caller, operationName: { value: "Microsoft.App/jobs/start/action" }, status: { value: "Succeeded" } });

/** Azure's answers, in order: the execution, then Activity Log pages. Each is JSON, or a status. */
const azure = (...answers: (object | number)[]) => {
  const urls: URL[] = [];
  const fetch = (async (url: URL) => {
    urls.push(new URL(url));
    const a = answers.shift();
    if (a === undefined) throw new Error(`unexpected call: ${url}`);
    return typeof a === "number" ? new Response(JSON.stringify({ error: { code: "AuthorizationFailed", message: "no" } }), { status: a }) : Response.json(a);
  }) as typeof globalThis.fetch;
  const waited: number[] = [];
  return { urls, run: (e: Record<string, string> = env) => new AzureJobRun({ env: e, fetch, token: async () => "t", wait: async (ms) => void waited.push(ms) }), waited };
};
const execution = { properties: { startTime: "2026-12-10T12:00:00Z" } };

test("who started it is the one caller the Activity Log has starting this job just before the run", async () => {
  const a = azure(execution, { value: [start("ops@acme.com"), { caller: "x@acme.com", operationName: { value: "Microsoft.App/jobs/write" } }, start("Ops@acme.com")] });
  assert.equal(await a.run().startedBy(), "ops@acme.com");
  assert.equal(a.urls[0]!.pathname, `${JOB}/executions/kuriko-migrate-abc12`);
  assert.equal(a.urls[1]!.pathname, "/subscriptions/00000000-0000-0000-0000-000000000001/providers/Microsoft.Insights/eventtypes/management/values");
  assert.equal(a.urls[1]!.searchParams.get("$filter"), `eventTimestamp ge '2026-12-10T11:50:00.000Z' and eventTimestamp le '2026-12-10T12:01:00.000Z' and resourceUri eq '${JOB}'`);
});

test("pages are followed, and a log that hasn't caught up yet is waited for", async () => {
  const next = `https://management.azure.com/subscriptions/00000000-0000-0000-0000-000000000001/providers/Microsoft.Insights/eventtypes/management/values?$skiptoken=2`;
  const a = azure(execution, { value: [] }, { value: [], nextLink: next }, { value: [start("ci-identity-object-id")] });
  assert.equal(await a.run().startedBy(), "ci-identity-object-id");
  assert.deepEqual(a.waited, [30_000]);
});

test("two people starting it then is an error, not a guess", async () => {
  await assert.rejects(azure(execution, { value: [start("ana@acme.com"), start("ops@acme.com")] }).run().startedBy(), /More than one caller[\s\S]*ana@acme\.com, ops@acme\.com/);
});

test("no record at all, after waiting, is an error", async () => {
  await assert.rejects(azure(execution, ...Array.from({ length: 20 }, () => ({ value: [] }))).run().startedBy(), /no record of who started this run/);
});

test("a brand new grant is waited for, and a missing one is an error", async () => {
  assert.equal(await azure(403, execution, { value: [start("ops@acme.com")] }).run().startedBy(), "ops@acme.com");
  await assert.rejects(azure(403, 403, 403, 403).run().startedBy(), /AuthorizationFailed/);
});

test("not a job, or not set up by the module, is an error before anything is called", async () => {
  await assert.rejects(azure().run({ ...env, CONTAINER_APP_JOB_EXECUTION_NAME: "" }).startedBy(), /isn't running as a Container Apps job/);
  await assert.rejects(azure().run({ ...env, KURIKO_AZURE_JOB: "kuriko-migrate" }).startedBy(), /KURIKO_AZURE_JOB/);
});

test("it only reads its own job and the Activity Log", async () => {
  const a = azure({ properties: { startTime: "2026-12-10T12:00:00Z" } }, { value: [], nextLink: "https://management.azure.com/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/kuriko/providers/Microsoft.App/jobs/other" });
  await assert.rejects(a.run().startedBy(), /only reads its own executions and the Activity Log/);
});

test("its secret store is Kuriko's own vault", async () => {
  assert.equal(await azure().run().secretStore(), "https://acme-kv.vault.azure.net");
  await assert.rejects(azure().run({ ...env, KURIKO_AZURE_KEY_VAULT: "acme-kv" }).secretStore(), /KURIKO_AZURE_KEY_VAULT/);
});
