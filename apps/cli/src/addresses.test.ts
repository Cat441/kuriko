import { test } from "node:test";
import assert from "node:assert/strict";
import { addresses, poolTags, restoreSetting, usage } from "./addresses.ts";

test("the pool is the tool address tags on the gateway, however Cloud Run's API names the lists", () => {
  const v1 = { spec: { traffic: [{ latestRevision: true, percent: 100 }, { tag: "t-0123abcd", latestRevision: true }] }, status: { traffic: [{ tag: "t-0123abcd" }, { tag: "t-ffffffff" }, { tag: "preview-1" }] } };
  assert.deepEqual(poolTags(v1), ["t-0123abcd", "t-ffffffff"]);
  const v2 = { traffic: [{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST", tag: "t-00000001" }], trafficStatuses: [{ tag: "t-00000001" }, { tag: "t-ABCDEF01" }, { tag: "t-12345" }] };
  assert.deepEqual(poolTags(v2), ["t-00000001"], "only 8 lowercase hex digits after t-");
  assert.deepEqual(poolTags({}), []);
  assert.deepEqual(poolTags(null), []);
});

test("on Azure, the pool is the tool address labels on the gateway's Container App", () => {
  const app = {
    properties: {
      latestRevisionName: "kuriko-gateway--88c37b1e",
      configuration: { ingress: { fqdn: "kuriko-gateway.example.azurecontainerapps.io", traffic: [{ revisionName: "kuriko-gateway--88c37b1e", weight: 100 }, { revisionName: "kuriko-gateway--88c37b1e", weight: 0, label: "t-e339896b" }, { revisionName: "kuriko-gateway--88c37b1e", weight: 0, label: "t-00000001" }] } },
    },
  };
  assert.deepEqual(poolTags(app), ["t-00000001", "t-e339896b"]);
});

test("used, free, and tools holding an address the gateway doesn't have", () => {
  const pool = ["t-00000001", "t-00000002", "t-00000003", "t-00000004"];
  assert.deepEqual(usage(pool, []), { total: 4, used: 0, free: 4, missing: [] });
  assert.deepEqual(usage(pool, ["t-00000002", "t-00000002", "t-00000003"]), { total: 4, used: 2, free: 2, missing: [] });
  assert.deepEqual(usage(pool, ["t-00000001", "t-0000000f", "t-0000000e"]), { total: 4, used: 1, free: 3, missing: ["t-0000000e", "t-0000000f"] });
  assert.deepEqual(usage([], ["t-00000001"]), { total: 0, used: 0, free: 0, missing: ["t-00000001"] });
});

test("addresses asks for a project and a region before touching the cloud", async () => {
  await assert.rejects(() => addresses({}), /Say which Google Cloud project/);
  await assert.rejects(() => addresses({ project: "acme-kuriko", region: "mars" }), /isn't a region/);
  await assert.rejects(() => addresses({ cloud: "azure", subscription: "00000000-0000-0000-0000-000000000001" }), /kuriko addresses --cloud azure --subscription <id> --resource-group <group>/);
});

test("the line that gives lost addresses back lists exactly them", () => {
  assert.equal(restoreSetting(["t-0000000f", "t-0000000e"]), 'tool_address_tags = ["t-0000000e", "t-0000000f"]');
  assert.equal(restoreSetting([]), "tool_address_tags = []");
});
