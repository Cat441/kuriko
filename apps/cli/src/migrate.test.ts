import { test } from "node:test";
import assert from "node:assert/strict";
import { migrate } from "./migrate.ts";

test("migrate asks for a project and a region before touching the cloud", async () => {
  await assert.rejects(() => migrate({}), /Say which Google Cloud project/);
  await assert.rejects(() => migrate({ project: "Not A Project" }), /Say which Google Cloud project/);
  await assert.rejects(() => migrate({ project: "acme-kuriko", region: "mars" }), /isn't a region/);
});

test("on Azure, migrate asks for a subscription and resource group before touching the cloud", async () => {
  await assert.rejects(() => migrate({ cloud: "azure" }), /kuriko migrate --cloud azure --subscription <id> --resource-group <group>/);
  await assert.rejects(() => migrate({ cloud: "azure", subscription: "00000000-0000-0000-0000-000000000001", resourceGroup: "kuriko", region: "uksouth" }), /--project and --region are for Google Cloud/);
});
