import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The gateway reads its settings from env; on GCP, Terraform sets them. A setting the code reads but
// the module never passes fails quietly (a fallback, or a feature switched off), so check they match.
const OPTIONAL_HERE = new Set(["PORT", "OIDC_JWKS_URL", "KURIKO_LOCAL_SECRETS_FILE", "KURIKO_LOCAL_TOOLS_PORT", "KURIKO_LOCAL_DATA_DIR", "KURIKO_DEMO_CRM_URL"]);

test("every setting the gateway reads is set by the GCP module", () => {
  const code = readFileSync(new URL("./main.ts", import.meta.url), "utf8");
  const read = new Set([...code.matchAll(/env\("([A-Z0-9_]+)"/g), ...code.matchAll(/process\.env\.([A-Z0-9_]+)/g)].map((m) => m[1]!));
  const tf = readFileSync(new URL("../../../infra/terraform/gcp/main.tf", import.meta.url), "utf8");
  const gateway = tf.slice(tf.indexOf('resource "google_cloud_run_v2_service" "gateway"'));
  const block = gateway.slice(0, gateway.indexOf("\nresource "));
  const set = new Set([...block.matchAll(/^\s*([A-Z][A-Z0-9_]+)\s*=/gm), ...block.matchAll(/name\s*=\s*"([A-Z][A-Z0-9_]+)"/g)].map((m) => m[1]!));
  const missing = [...read].filter((n) => !OPTIONAL_HERE.has(n) && !set.has(n));
  assert.deepEqual(missing, [], `read by apps/gateway/src/main.ts but not set in infra/terraform/gcp: ${missing.join(", ")}`);
});
