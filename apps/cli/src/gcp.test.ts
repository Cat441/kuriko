import { test } from "node:test";
import assert from "node:assert/strict";
import { CommandError } from "./exec.ts";
import { isBillingQuota } from "./gcp.ts";

test("Google's 'billing quota exceeded' is recognised (as gcloud printed it in a real install), other failures aren't", () => {
  const real = `ERROR: (gcloud.billing.projects.link) FAILED_PRECONDITION: Precondition check failed.
- '@type': type.googleapis.com/google.rpc.QuotaFailure
  violations:
  - description: 'Cloud billing quota exceeded: https://support.google.com/code/contact/billing_quota_increase'`;
  assert.equal(isBillingQuota(new CommandError("gcloud billing", 1, real)), true);
  assert.equal(isBillingQuota(new CommandError("gcloud billing", 1, "ERROR: PERMISSION_DENIED: The caller does not have permission")), false);
  assert.equal(isBillingQuota(new Error("Cloud billing quota exceeded")), false); // only gcloud's own failures
});
