// Where an install is, in any cloud, and running its jobs there. Most of what the CLI does inside an
// install (migrations, policy, tool addresses) is one run of its kuriko-migrate job with some arguments.
import { DEFAULT_REGION, isProjectId, isRegion, type Answers } from "./config.ts";
import * as aws from "./aws.ts";
import * as azure from "./azure.ts";
import * as gcp from "./gcp.ts";

export type GcpInstall = Pick<Answers, "project" | "region">;
export type Where = GcpInstall | azure.AzureInstall | aws.AwsInstall;

export const isAzure = (a: Where): a is azure.AzureInstall => (a as { cloud?: string }).cloud === "azure";
export const isAws = (a: Where): a is aws.AwsInstall => (a as { cloud?: string }).cloud === "aws";
export const isGcp = (a: Where): a is GcpInstall => !isAzure(a) && !isAws(a);

/** Where an install in the installs folder is, from its answers. */
export const installWhere = (a: Answers): Where =>
  a.host === "azure" && a.azure
    ? { cloud: "azure", subscription: a.azure.subscription, resourceGroup: a.azure.resourceGroup }
    : a.host === "aws"
      ? { cloud: "aws", region: a.region, prefix: a.project }
      : { project: a.project, region: a.region };

/** What to call the install in messages: its project, its resource group, or its prefix. */
export const nameOf = (a: Where) => (isAzure(a) ? a.resourceGroup : isAws(a) ? a.prefix : a.project);

/** The options that say where, as the command line had them, for printing a command to run next. */
export const whereFlags = (a: Where, region?: string) =>
  isAzure(a)
    ? `--cloud azure --subscription ${a.subscription} --resource-group ${a.resourceGroup}`
    : isAws(a)
      ? `--cloud aws --region ${a.region} --prefix ${a.prefix}`
      : `--project ${a.project}${region ? ` --region ${a.region}` : ""}`;

/** One run of an install's job (its own command, or `node <args>`), waited for, with its logs. */
export function runJobIn(a: Where, job: string, args?: string[]): Promise<{ code: number | null; logs: string[] }> {
  return isAzure(a) ? azure.runJob(a, job, args) : isAws(a) ? aws.runJob(a, job, args) : gcp.runJob(a.project, a.region, job, args);
}

export interface WhereOptions {
  cloud?: string;
  project?: string;
  region?: string;
  subscription?: string;
  resourceGroup?: string;
  prefix?: string;
}

/**
 * The install a command names: --project (and --region) on Google Cloud, or --cloud azure with
 * --subscription and --resource-group, or --cloud aws with --region (or the AWS CLI's AWS_REGION) and
 * --prefix (the module's; kuriko by default). `command` is how to write it, for the error that says what's missing.
 */
export function chooseWhere(o: WhereOptions, command: string): Where {
  const cloud = o.cloud ?? "gcp";
  if (cloud !== "aws" && o.prefix) throw new Error("--prefix is for AWS: add --cloud aws.");
  if (cloud === "aws") {
    if (o.project || o.subscription || o.resourceGroup) throw new Error("On AWS, say --region and --prefix (the module's): --project, --subscription and --resource-group are for the other clouds.");
    const region = o.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
    const prefix = o.prefix ?? "kuriko";
    if (!region) throw new Error(`Say which region: kuriko ${command} --cloud aws --region <region> --prefix <prefix>`);
    if (!aws.isAwsRegion(region)) throw new Error(`${region} isn't an AWS region (like eu-west-2).`);
    if (!aws.isPrefix(prefix)) throw new Error(`${prefix} isn't a module prefix: 3 to 20 lowercase letters, digits and hyphens, starting with a letter.`);
    return { cloud: "aws", region, prefix };
  }
  if (cloud === "azure") {
    if (o.project || o.region) throw new Error("--project and --region are for Google Cloud. On Azure, say --subscription and --resource-group.");
    if (!o.subscription || !azure.isSubscriptionId(o.subscription) || !o.resourceGroup)
      throw new Error(`Say which subscription and resource group: kuriko ${command} --cloud azure --subscription <id> --resource-group <group>`);
    if (!azure.isResourceGroup(o.resourceGroup)) throw new Error(`${o.resourceGroup} isn't a resource group's name.`);
    return { cloud: "azure", subscription: o.subscription, resourceGroup: o.resourceGroup };
  }
  if (cloud !== "gcp") throw new Error(`--cloud is gcp (the default), azure or aws, not ${cloud}.`);
  if (o.subscription || o.resourceGroup) throw new Error("--subscription and --resource-group are for Azure: add --cloud azure.");
  const { project, region = DEFAULT_REGION } = o;
  if (!project || !isProjectId(project)) throw new Error(`Say which Google Cloud project: kuriko ${command} --project <project-id>`);
  if (!isRegion(region)) throw new Error(`${region} isn't a region (like europe-west2).`);
  return { project, region };
}

/** Fails with what to do if the cloud's CLI isn't signed in. */
export const requireSignIn = (a: Where) => (isAzure(a) ? azure.requireSignIn() : isAws(a) ? aws.requireSignIn() : gcp.requireSignIn({ gcloudOnly: true }));
