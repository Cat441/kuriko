// kuriko migrate: runs an install's database migration (the kuriko-migrate job) and waits for it, for a
// team that applies the Terraform module from its own pipeline. Kuriko itself can't change its database's
// structure, on purpose: only this job can. kuriko install and upgrade run it themselves.
import { chooseWhere, nameOf, requireSignIn, type WhereOptions } from "./jobs.ts";
import { job } from "./steps.ts";
import { step } from "./ui.ts";

export async function migrate(opts: WhereOptions) {
  const a = chooseWhere(opts, "migrate");
  await requireSignIn(a);
  step(`Migrating the database in ${nameOf(a)}`);
  await job(a, "kuriko-migrate", undefined, "Database schema");
}
