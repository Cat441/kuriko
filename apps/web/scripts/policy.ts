// policy.yaml plan and apply, run through the migrate job:
//   gcloud run jobs execute kuriko-migrate --args=scripts/policy.ts,plan,<base64 policy.yaml>
//   az containerapp job start -n kuriko-migrate -g <group> --command node --args scripts/policy.ts plan <base64 policy.yaml>
// The interface is described in ../src/lib/policy-task.ts.
import type { JobRun } from "@kuriko/adapter-core";
import { connect } from "@kuriko/db";
import { policyTask, runPolicyTask } from "../src/lib/policy-task.ts";

/** This run, as the cloud it's in sees it. Only that cloud's package is loaded. */
async function thisRun(cloud: string): Promise<JobRun> {
  if (cloud === "gcp") return new (await import("@kuriko/adapter-gcp/job-run")).GcpJobRun();
  if (cloud === "azure") return new (await import("@kuriko/adapter-azure/job-run")).AzureJobRun();
  throw new Error(`KURIKO_CLOUD=${cloud}: policy apply runs only in a cloud install (gcp, azure).`);
}

async function main() {
  const task = policyTask(process.argv.slice(2));
  const job = await thisRun(process.env.KURIKO_CLOUD || "gcp");
  const sql = connect(process.env.DATABASE_URL!, { max: 1 });
  try {
    for (const line of await runPolicyTask(task, { sql, job, dataSourceSecrets: process.env.KURIKO_DATA_SOURCE_SECRETS })) console.log(line);
  } finally {
    await sql.end();
  }
}

main().then(
  () => process.exit(0),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  },
);
