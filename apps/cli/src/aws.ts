// The AWS CLI (aws) calls the kuriko command makes for an AWS install. An install is found by its
// region and the module's prefix alone: its cluster is <prefix>, its migrate task's definition
// <prefix>-migrate. Secret values reach aws on stdin only: never as an argument, never written to disk.
import { CommandError, run } from "./exec.ts";

/** Where an AWS install is: the module's region and prefix. */
export interface AwsInstall {
  cloud: "aws";
  region: string;
  prefix: string;
}

/** The module's rule for its prefix. */
export const isPrefix = (s: string) => /^[a-z][a-z0-9-]{1,18}[a-z0-9]$/.test(s);
/** An AWS region's name, like eu-west-2 or us-gov-west-1. */
export const isAwsRegion = (s: string) => /^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\d$/.test(s);

/** How this file calls aws: arguments, and maybe stdin. Tests pass their own. */
export type Aws = (args: string[], input?: string) => Promise<string>;
export interface AwsDeps {
  aws?: Aws;
  sleep?: (ms: number) => Promise<void>;
}
/**
 * With input, aws reads it from a real pipe (cat's): Node gives a child's stdin as a socket, which aws
 * can't open as /dev/stdin on macOS. The value still never goes in an argument or a file.
 */
const realAws: Aws = (args, input) => (input === undefined ? run("aws", args) : run("sh", ["-c", 'cat | "$@"', "sh", "aws", ...args], { input }));
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function json<T>(aws: Aws, at: Pick<AwsInstall, "region">, args: string[], input?: string): Promise<T> {
  const out = await aws([...args, "--region", at.region, "--output", "json"], input);
  return (out.trim() ? JSON.parse(out) : {}) as T;
}

/** AWS's answer for something that isn't there. */
const notFound = (e: unknown) => e instanceof CommandError && /ResourceNotFoundException|DBInstanceNotFound|Unable to describe task definition|ClusterNotFoundException|ServiceNotFoundException/i.test(e.stderr);

/** Fails with what to do if aws isn't installed or signed in. */
export async function requireSignIn(deps: AwsDeps = {}) {
  try {
    await (deps.aws ?? realAws)(["sts", "get-caller-identity", "--output", "json"]);
  } catch (e) {
    if (e instanceof CommandError && e.code === null) throw new Error("The AWS CLI (aws) isn't installed: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html");
    const sso = e instanceof CommandError && /sso|Token has expired|refresh/i.test(e.stderr);
    throw new Error(`The AWS CLI isn't signed in${sso ? " (its sign-in has expired)" : ""}. Run ${sso ? "aws sso login" : "aws configure, or aws sso login"} (with AWS_PROFILE set if you use profiles), then this again.`);
  }
}

/** Who aws is signed in as: the ARN AWS gives the caller (a role session's ends with the person's sign-in name). */
export async function callerArn(deps: AwsDeps = {}): Promise<string> {
  return JSON.parse(await (deps.aws ?? realAws)(["sts", "get-caller-identity", "--output", "json"])).Arn as string;
}

// ---------------------------------------------------------------- an install's migrate task

interface ContainerDefinition {
  name: string;
  environment?: { name: string; value: string }[];
  logConfiguration?: { logDriver?: string; options?: Record<string, string> };
}
export interface TaskDefinition {
  taskDefinitionArn: string;
  containerDefinitions: ContainerDefinition[];
}

/** The install's task definition for one of its apps (web, gateway, migrate), or null if there's none. */
export async function taskDefinition(at: AwsInstall, app: string, deps: AwsDeps = {}): Promise<TaskDefinition | null> {
  try {
    return (await json<{ taskDefinition: TaskDefinition }>(deps.aws ?? realAws, at, ["ecs", "describe-task-definition", "--task-definition", `${at.prefix}-${app}`])).taskDefinition;
  } catch (e) {
    if (notFound(e) || (e instanceof CommandError && /ClientException/.test(e.stderr))) return null;
    throw e;
  }
}

/** A setting on a task definition's container, as the module set it. */
export const taskSetting = (d: TaskDefinition, name: string) => d.containerDefinitions[0]?.environment?.find((e) => e.name === name)?.value;

/** The most characters of overrides ECS takes in one RunTask. */
export const MAX_OVERRIDES = 8192;

/** A run's overrides: the task's own container (image, settings, secrets) running `node <args>`. */
export const overrides = (container: string, args: readonly string[]) => ({ containerOverrides: [{ name: container, command: ["node", ...args] }] });

/** How many characters a run with these arguments takes of ECS's MAX_OVERRIDES. */
export const overridesSize = (args: readonly string[], container = "migrate") => JSON.stringify(overrides(container, args)).length;

/** How often to look at a run. */
const POLL_MS = 5_000;

/** The run's log stream: the awslogs driver names it <stream prefix>/<container>/<task id>. */
export function logStream(d: TaskDefinition, taskArn: string): { group: string; stream: string } | null {
  const c = d.containerDefinitions[0];
  const o = c?.logConfiguration?.options;
  if (!c || c.logConfiguration?.logDriver !== "awslogs" || !o?.["awslogs-group"]) return null;
  const id = taskArn.split("/").pop()!;
  return { group: o["awslogs-group"], stream: `${o["awslogs-stream-prefix"] ? `${o["awslogs-stream-prefix"]}/` : ""}${c.name}/${id}` };
}

/**
 * Starts one run of the install's migrate task and waits for it, then reads its log. With `args`, the
 * run is the task's own container running `node <args>`: ECS overrides only the command, so its image,
 * settings and secrets stay the module's. It runs in the web app's network (its subnets and security
 * group), as the module's migrate_command does.
 *
 * A run that never started its container (an image it couldn't pull, a secret it couldn't read) has no
 * exit code: that's null, as on the other clouds, with ECS's reason.
 */
export async function runJob(at: AwsInstall, name: string, args?: string[], deps: AwsDeps = {}): Promise<{ code: number | null; logs: string[] }> {
  if (name !== "kuriko-migrate") throw new Error(`An AWS install has no ${name} job.`);
  const aws = deps.aws ?? realAws;
  const sleep = deps.sleep ?? realSleep;
  const def = await taskDefinition(at, "migrate", { aws });
  if (!def) throw new Error(`${at.prefix} has no migrate task in ${at.region}. Is Kuriko applied there yet, and are --prefix and --region the module's?`);
  const container = def.containerDefinitions[0]?.name ?? "migrate";
  const service = await json<{ services?: { networkConfiguration?: unknown }[] }>(aws, at, ["ecs", "describe-services", "--cluster", at.prefix, "--services", "web"]);
  const network = service.services?.[0]?.networkConfiguration;
  if (!network) throw new Error(`${at.prefix} has no web service to run the migrate task beside. Is Kuriko applied there yet?`);

  const run = ["ecs", "run-task", "--cluster", at.prefix, "--task-definition", def.taskDefinitionArn, "--launch-type", "FARGATE", "--network-configuration", JSON.stringify(network)];
  if (args) {
    // As arguments: they hold no credentials (a policy file names secrets, never holds them), and
    // ECS and CloudTrail keep them with the run anyway.
    const o = JSON.stringify(overrides(container, args));
    if (o.length > MAX_OVERRIDES) throw new Error(`What this sends the migrate task is too big for ECS (${o.length} of ${MAX_OVERRIDES} characters).`);
    run.push("--overrides", o);
  }
  const started = await json<{ tasks?: { taskArn: string }[]; failures?: { reason?: string; detail?: string }[] }>(aws, at, run);
  const taskArn = started.tasks?.[0]?.taskArn;
  if (!taskArn) {
    const f = started.failures?.[0];
    return { code: null, logs: [`ECS didn't start the task: ${[f?.reason, f?.detail].filter(Boolean).join(": ") || "no reason given"}`] };
  }

  type Task = { lastStatus?: string; stoppedReason?: string; containers?: { exitCode?: number; reason?: string }[] };
  let task: Task = {};
  for (;;) {
    task = (await json<{ tasks?: Task[] }>(aws, at, ["ecs", "describe-tasks", "--cluster", at.prefix, "--tasks", taskArn])).tasks?.[0] ?? {};
    if (task.lastStatus === "STOPPED") break;
    await sleep(POLL_MS);
  }

  const logs: string[] = [];
  const where = logStream(def, taskArn);
  if (where) {
    try {
      for (let token: string | undefined, pages = 0; pages < 50; pages++) {
        const page = await json<{ events?: { message: string }[]; nextForwardToken?: string }>(aws, at, [
          "logs", "get-log-events", "--log-group-name", where.group, "--log-stream-name", where.stream, "--start-from-head", ...(token ? ["--next-token", token] : []),
        ]);
        logs.push(...(page.events ?? []).map((e) => e.message.replace(/\n$/, "")).filter(Boolean));
        // The last page hands back the token it was given.
        if (!page.nextForwardToken || page.nextForwardToken === token) break;
        token = page.nextForwardToken;
      }
    } catch (e) {
      if (!notFound(e)) throw e; // a run that never started its container has no stream
    }
  }
  const c = task.containers?.[0];
  if (c?.exitCode === undefined || c.exitCode === null) {
    const why = [task.stoppedReason, c?.reason].filter(Boolean).join(": ") || "it stopped without starting";
    return { code: null, logs: logs.length ? logs : [`task ${taskArn.split("/").pop()}: ${why}`] };
  }
  return { code: c.exitCode, logs };
}

// ---------------------------------------------------------------- secrets and the database

/** The partial ARN that a secret's name follows in this account and region: how the install names its own secrets. */
export const secretArnPrefix = (region: string, account: string) => `arn:aws:secretsmanager:${region}:${account}:secret:`;

/** Whether Secrets Manager has the secret (names only: never its value). One scheduled for deletion is reported as such. */
export async function secretState(at: Pick<AwsInstall, "region">, secret: string, deps: AwsDeps = {}): Promise<"exists" | "missing" | "deleted"> {
  // A secret in another region is looked up there.
  const region = /^arn:aws[a-z-]*:secretsmanager:([a-z0-9-]+):/.exec(secret)?.[1] ?? at.region;
  try {
    const d = await json<{ DeletedDate?: string }>(deps.aws ?? realAws, { region }, ["secretsmanager", "describe-secret", "--secret-id", secret]);
    return d.DeletedDate ? "deleted" : "exists";
  } catch (e) {
    if (notFound(e) || (e instanceof CommandError && /AccessDenied/i.test(e.stderr))) return "missing";
    throw e;
  }
}

/** Makes a secret with its value on stdin. Secrets Manager refuses a name that exists, so this never replaces one. */
export async function createSecret(at: Pick<AwsInstall, "region">, name: string, value: string, deps: AwsDeps = {}) {
  await (deps.aws ?? realAws)(
    ["secretsmanager", "create-secret", "--region", at.region, "--name", name, "--secret-string", "file:///dev/stdin", "--tags", "Key=managed-by,Value=kuriko", "--output", "json"],
    value,
  );
}

/** Whether the install's database (an RDS instance named <prefix>) exists yet. */
export async function databaseExists(at: AwsInstall, deps: AwsDeps = {}): Promise<boolean> {
  try {
    await json(deps.aws ?? realAws, at, ["rds", "describe-db-instances", "--db-instance-identifier", at.prefix]);
    return true;
  } catch (e) {
    if (notFound(e)) return false;
    throw e;
  }
}
