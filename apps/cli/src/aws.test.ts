import { test } from "node:test";
import assert from "node:assert/strict";
import { CommandError } from "./exec.ts";
import { MAX_OVERRIDES, deleteToolFunction, logStream, overridesSize, runJob, secretState, toolFunctions, type Aws, type TaskDefinition } from "./aws.ts";
import { chooseWhere, whereFlags } from "./jobs.ts";
import { ensureAwsSecrets } from "./secrets.ts";

const at = { cloud: "aws" as const, region: "eu-west-2", prefix: "kuriko-t" };
const TASK = "arn:aws:ecs:eu-west-2:111122223333:task/kuriko-t/0123456789abcdef";
const def: TaskDefinition = {
  taskDefinitionArn: "arn:aws:ecs:eu-west-2:111122223333:task-definition/kuriko-t-migrate:7",
  containerDefinitions: [
    {
      name: "migrate",
      environment: [{ name: "KURIKO_CLOUD", value: "aws" }],
      logConfiguration: { logDriver: "awslogs", options: { "awslogs-group": "/kuriko-t/migrate", "awslogs-region": "eu-west-2", "awslogs-stream-prefix": "migrate" } },
    },
  ],
};
const network = { awsvpcConfiguration: { subnets: ["subnet-1", "subnet-2"], securityGroups: ["sg-1"], assignPublicIp: "DISABLED" } };
const notFound = (what: string) => new CommandError("aws", 254, `An error occurred (ResourceNotFoundException) when calling the ${what} operation: not found`);

/**
 * A fake aws: answers each call by its service and operation (`ecs run-task`), from `answers` (a list is
 * answered in order, its last answer repeated). Records each call's arguments, and what went on stdin.
 */
function fakeAws(answers: Record<string, unknown>) {
  const calls: { op: string; args: string[]; input?: string }[] = [];
  const aws: Aws = async (args, input) => {
    const op = `${args[0]} ${args[1]}`;
    calls.push({ op, args, ...(input === undefined ? {} : { input }) });
    const a = answers[op];
    if (a === undefined) throw new Error(`unexpected aws ${op}`);
    const next = Array.isArray(a) ? (a.length > 1 ? a.shift() : a[0]) : a;
    if (next instanceof Error) throw next;
    return JSON.stringify(next);
  };
  return { aws, calls, sleep: async () => {} };
}

const migrate = (statuses: unknown[], logs: unknown[] = [{ events: [{ message: "Migrating\n" }, { message: "KURIKO_RESULT {}" }], nextForwardToken: "f/1" }, { events: [], nextForwardToken: "f/1" }]) =>
  fakeAws({
    "ecs describe-task-definition": { taskDefinition: def },
    "ecs describe-services": { services: [{ networkConfiguration: network }] },
    "ecs run-task": { tasks: [{ taskArn: TASK }], failures: [] },
    "ecs describe-tasks": statuses.map((t) => ({ tasks: [t] })),
    "logs get-log-events": logs,
  });

test("a run with arguments is the task's own container running node with them, in the web app's network", async () => {
  const f = migrate([{ lastStatus: "PROVISIONING" }, { lastStatus: "RUNNING" }, { lastStatus: "STOPPED", containers: [{ exitCode: 0 }] }]);
  const r = await runJob(at, "kuriko-migrate", ["scripts/policy.ts", "plan", "H4sI"], f);
  assert.deepEqual(r, { code: 0, logs: ["Migrating", "KURIKO_RESULT {}"] });

  const describe = f.calls.find((c) => c.op === "ecs describe-task-definition")!;
  assert.deepEqual(describe.args.slice(2, 4), ["--task-definition", "kuriko-t-migrate"]);
  assert.ok(describe.args.includes("eu-west-2"));
  const start = f.calls.find((c) => c.op === "ecs run-task")!;
  const opt = (name: string) => start.args[start.args.indexOf(name) + 1];
  assert.equal(opt("--cluster"), "kuriko-t");
  assert.equal(opt("--task-definition"), def.taskDefinitionArn);
  assert.equal(opt("--launch-type"), "FARGATE");
  assert.deepEqual(JSON.parse(opt("--network-configuration")!), network);
  assert.deepEqual(JSON.parse(opt("--overrides")!), { containerOverrides: [{ name: "migrate", command: ["node", "scripts/policy.ts", "plan", "H4sI"] }] });
  assert.equal(f.calls.filter((c) => c.op === "ecs describe-tasks").length, 3, "it waited for the run to stop");
  const logs = f.calls.filter((c) => c.op === "logs get-log-events");
  assert.equal(logs.length, 2, "it read pages until the token came back the same");
  assert.ok(logs[0]!.args.includes("migrate/migrate/0123456789abcdef"));
  assert.ok(logs[1]!.args.includes("f/1"));
});

test("a run without arguments starts the task as it is", async () => {
  const f = migrate([{ lastStatus: "STOPPED", containers: [{ exitCode: 0 }] }]);
  await runJob(at, "kuriko-migrate", undefined, f);
  assert.ok(!f.calls.find((c) => c.op === "ecs run-task")!.args.includes("--overrides"));
});

test("a run that failed is its exit code, with its log", async () => {
  const f = migrate([{ lastStatus: "STOPPED", containers: [{ exitCode: 1 }] }], [{ events: [{ message: "Error: nope" }], nextForwardToken: "f/1" }, { events: [], nextForwardToken: "f/1" }]);
  assert.deepEqual(await runJob(at, "kuriko-migrate", undefined, f), { code: 1, logs: ["Error: nope"] });
});

test("a run that never started its container is null, with ECS's reason", async () => {
  const f = migrate(
    [{ lastStatus: "STOPPED", stoppedReason: "ResourceInitializationError: unable to pull secrets", containers: [{ reason: "CannotPullContainerError" }] }],
    [notFound("GetLogEvents")],
  );
  const r = await runJob(at, "kuriko-migrate", undefined, f);
  assert.equal(r.code, null);
  assert.match(r.logs[0]!, /0123456789abcdef: ResourceInitializationError: unable to pull secrets: CannotPullContainerError/);
});

test("a run ECS refused to start is null, with its reason", async () => {
  const f = fakeAws({
    "ecs describe-task-definition": { taskDefinition: def },
    "ecs describe-services": { services: [{ networkConfiguration: network }] },
    "ecs run-task": { tasks: [], failures: [{ reason: "RESOURCE:ENI", detail: "no addresses left" }] },
  });
  assert.deepEqual(await runJob(at, "kuriko-migrate", undefined, f), { code: null, logs: ["ECS didn't start the task: RESOURCE:ENI: no addresses left"] });
});

test("an install with no migrate task says to check the prefix and region", async () => {
  const f = fakeAws({ "ecs describe-task-definition": new CommandError("aws", 254, "An error occurred (ClientException) when calling the DescribeTaskDefinition operation: Unable to describe task definition.") });
  await assert.rejects(runJob(at, "kuriko-migrate", undefined, f), /kuriko-t has no migrate task in eu-west-2.*--prefix and --region/);
});

test("arguments bigger than ECS takes are refused before anything starts", async () => {
  const f = migrate([]);
  const big = ["scripts/policy.ts", "plan", "x".repeat(MAX_OVERRIDES)];
  assert.ok(overridesSize(big) > MAX_OVERRIDES);
  await assert.rejects(runJob(at, "kuriko-migrate", big, f), /too big for ECS/);
  assert.ok(!f.calls.some((c) => c.op === "ecs run-task"));
});

test("the log stream is the awslogs driver's: prefix, container, task id", () => {
  assert.deepEqual(logStream(def, TASK), { group: "/kuriko-t/migrate", stream: "migrate/migrate/0123456789abcdef" });
  assert.equal(logStream({ ...def, containerDefinitions: [{ name: "migrate" }] }, TASK), null);
});

test("a secret elsewhere is looked up in its own region; one scheduled for deletion says so", async () => {
  const f = fakeAws({ "secretsmanager describe-secret": [{ Name: "a" }, { Name: "b", DeletedDate: "2026-12-01" }, notFound("DescribeSecret")] });
  assert.equal(await secretState(at, "arn:aws:secretsmanager:us-east-1:111122223333:secret:crm", f), "exists");
  assert.ok(f.calls[0]!.args.includes("us-east-1"));
  assert.equal(await secretState(at, "old", f), "deleted");
  assert.equal(await secretState(at, "none", f), "missing");
});

test("kuriko secrets on AWS makes what's missing, values on stdin, and never replaces one", async () => {
  const f = fakeAws({
    "secretsmanager describe-secret": [notFound("DescribeSecret"), { Name: "kuriko-auth-secret" }, notFound("DescribeSecret"), notFound("DescribeSecret")],
    "rds describe-db-instances": notFound("DescribeDBInstances"),
    "secretsmanager create-secret": { Name: "made" },
  });
  const r = await ensureAwsSecrets(at, f);
  assert.deepEqual(r.kept, ["kuriko-auth-secret"]);
  assert.deepEqual(r.made, ["kuriko-database-url", "kuriko-gateway-database-url", "kuriko-web-database-url"]);
  const made = f.calls.filter((c) => c.op === "secretsmanager create-secret");
  for (const c of made) {
    assert.ok(c.args.includes("file:///dev/stdin"));
    assert.ok(!c.args.some((a) => a.startsWith("postgres://")), "no value on the command line");
    assert.match(c.input!, /^postgres:\/\/kuriko(_gateway|_web)?:[0-9a-f]{40}@db\.kuriko-t\.internal:5432\/kuriko\?sslmode=no-verify$/);
  }
});

test("kuriko secrets on AWS refuses to make a database password for a database that exists", async () => {
  const f = fakeAws({ "secretsmanager describe-secret": notFound("DescribeSecret"), "rds describe-db-instances": { DBInstances: [{}] } });
  await assert.rejects(ensureAwsSecrets(at, f), /database kuriko-t already exists.*locked out/);
  assert.ok(!f.calls.some((c) => c.op === "secretsmanager create-secret"));
});

test("an AWS install is named by its region and prefix", () => {
  const was = { AWS_REGION: process.env.AWS_REGION, AWS_DEFAULT_REGION: process.env.AWS_DEFAULT_REGION };
  delete process.env.AWS_REGION;
  delete process.env.AWS_DEFAULT_REGION;
  try {
    assert.deepEqual(chooseWhere({ cloud: "aws", region: "eu-west-2", prefix: "kuriko-t" }, "migrate"), at);
    assert.deepEqual(chooseWhere({ cloud: "aws", region: "us-east-1" }, "migrate"), { cloud: "aws", region: "us-east-1", prefix: "kuriko" });
    assert.throws(() => chooseWhere({ cloud: "aws" }, "migrate"), /Say which region: kuriko migrate --cloud aws --region/);
    process.env.AWS_REGION = "eu-west-1";
    assert.deepEqual(chooseWhere({ cloud: "aws" }, "migrate"), { cloud: "aws", region: "eu-west-1", prefix: "kuriko" });
    assert.throws(() => chooseWhere({ cloud: "aws", region: "europe-west2" }, "migrate"), /isn't an AWS region/);
    assert.throws(() => chooseWhere({ cloud: "aws", prefix: "Kuriko" }, "migrate"), /isn't a module prefix/);
    assert.throws(() => chooseWhere({ cloud: "aws", project: "acme" }, "migrate"), /--region and --prefix/);
    assert.throws(() => chooseWhere({ prefix: "kuriko" }, "migrate"), /--prefix is for AWS/);
    assert.equal(whereFlags(at), "--cloud aws --region eu-west-2 --prefix kuriko-t");
  } finally {
    for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test("destroy's tools: only <prefix>-tool-* functions whose kuriko-tool tag is their own id", async () => {
  const fn = (n: string) => ({ functionName: n, functionArn: `arn:aws:lambda:eu-west-2:111122223333:web-function/${n}` });
  const tags: Record<string, Record<string, string>> = {
    "kuriko-t-tool-notes": { "kuriko-tool": "notes" },
    "kuriko-t-tool-impostor": { "kuriko-tool": "notes" },
    "kuriko-t-tool-untagged": {},
  };
  const f = fakeAws({ "lambda-web list-web-functions": { functions: [...Object.keys(tags), "kuriko-tt-tool-x", "other"].map(fn) } });
  const aws: Aws = async (args, input) => {
    if (args[1] === "list-tags") return JSON.stringify({ tags: tags[args[args.indexOf("--resource") + 1]!.split("/").pop()!] ?? {} });
    return f.aws(args, input);
  };
  assert.deepEqual(await toolFunctions(at, { aws }), ["kuriko-t-tool-notes"]);
});

test("deleting a tool's function waits until it's gone, and a function already gone is fine", async () => {
  const f = fakeAws({ "lambda-web delete-web-function": {}, "lambda-web get-web-function": [{ state: "Deleting" }, { state: "Deleting" }, notFound("GetWebFunction")] });
  await deleteToolFunction(at, "kuriko-t-tool-notes", f);
  assert.deepEqual(f.calls.map((c) => c.op), ["lambda-web delete-web-function", "lambda-web get-web-function", "lambda-web get-web-function", "lambda-web get-web-function"]);
  const gone = fakeAws({ "lambda-web delete-web-function": notFound("DeleteWebFunction"), "lambda-web get-web-function": notFound("GetWebFunction") });
  await deleteToolFunction(at, "kuriko-t-tool-notes", gone);
});
