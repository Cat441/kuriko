import { test } from "node:test";
import assert from "node:assert/strict";
import { cloudAdapter } from "./clouds.ts";

test("an unknown cloud lists the ones there are", async () => {
  await assert.rejects(cloudAdapter("oracle", {}), /KURIKO_CLOUD=oracle isn't supported \(local, gcp, azure, aws\)/);
  for (const name of ["toString", "__proto__", "constructor", ""]) await assert.rejects(cloudAdapter(name, {}), /isn't supported/, name);
});

test("each cloud reads its own settings", async () => {
  await assert.rejects(cloudAdapter("gcp", {}), /Missing required env var KURIKO_GCP_PROJECT/);
  await assert.rejects(cloudAdapter("local", {}), /Missing required env var KURIKO_LOCAL_SECRETS_FILE/);
  await assert.rejects(cloudAdapter("azure", {}), /Missing required env var KURIKO_AZURE_SUBSCRIPTION/);
  await assert.rejects(cloudAdapter("aws", {}), /Missing required env var KURIKO_AWS_REGION/);
});
