// policy.yaml plan and apply, run through the migrate job:
//   gcloud run jobs execute kuriko-migrate --args=scripts/policy.ts,plan,<base64 policy.yaml>
// The interface is described in ../src/lib/policy-task.ts.
import { GcpJobRun } from "@kuriko/adapter-gcp/job-run";
import { connect } from "@kuriko/db";
import { policyTask, runPolicyTask } from "../src/lib/policy-task.ts";

async function main() {
  const task = policyTask(process.argv.slice(2));
  const sql = connect(process.env.DATABASE_URL!, { max: 1 });
  try {
    for (const line of await runPolicyTask(task, { sql, job: new GcpJobRun(), dataSourceSecrets: process.env.KURIKO_DATA_SOURCE_SECRETS })) console.log(line);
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
