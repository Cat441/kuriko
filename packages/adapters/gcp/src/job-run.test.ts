import { test } from "node:test";
import assert from "node:assert/strict";
import { GcpApiError, type Call } from "./api.ts";
import { GcpJobRun } from "./job-run.ts";

const env = { CLOUD_RUN_JOB: "kuriko-migrate", CLOUD_RUN_EXECUTION: "kuriko-migrate-abc12" };
const metadata = async (path: string) => (path === "project/project-id" ? "acme-kuriko" : "projects/123/regions/europe-west2");
const answering = (...answers: (object | Error)[]) => {
  const urls: string[] = [];
  const call = (async (_method: string, url: string) => {
    urls.push(url);
    const a = answers.shift()!;
    if (a instanceof Error) throw a;
    return a;
  }) as Call;
  return { urls, call, wait: async () => {} };
};
const denied = () => new GcpApiError(403, "Permission 'run.executions.get' denied");

test("who started it is read from this run's own execution", async () => {
  const api = answering({ creator: "ops@acme.com" });
  assert.equal(await new GcpJobRun({ env, metadata, ...api }).startedBy(), "ops@acme.com");
  assert.deepEqual(api.urls, ["https://run.googleapis.com/v2/projects/acme-kuriko/locations/europe-west2/jobs/kuriko-migrate/executions/kuriko-migrate-abc12"]);
});

test("a brand new grant is waited for, and a missing one is an error", async () => {
  assert.equal(await new GcpJobRun({ env, metadata, ...answering(denied(), { creator: "ci@acme.iam.gserviceaccount.com" }) }).startedBy(), "ci@acme.iam.gserviceaccount.com");
  await assert.rejects(new GcpJobRun({ env, metadata, ...answering(denied(), denied(), denied(), denied()) }).startedBy(), /denied/);
});

test("nobody recorded, or not a job at all, is an error rather than a blank name", async () => {
  await assert.rejects(new GcpJobRun({ env, metadata, ...answering({}) }).startedBy(), /recorded nobody/);
  await assert.rejects(new GcpJobRun({ env: {}, metadata, ...answering() }).startedBy(), /isn't running as a Cloud Run job/);
});
