import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { NotFoundError, runAdapterContract } from "@kuriko/adapter-core";
import { createGcpAdapter, fromEnv, invokeAudience, serviceId } from "./index.ts";

/** The names an install's Terraform gives these (infra/terraform/gcp). */
const builderCfg = (project: string, region = "europe-west2") => ({
  sourcesBucket: `${project}-kuriko-sources`,
  logsBucket: `${project}-kuriko-build-logs`,
  builderServiceAccount: `kuriko-builder@${project}.iam.gserviceaccount.com`,
  toolsRepository: `${region}-docker.pkg.dev/${project}/kuriko-tools`,
  toolSubnetwork: `projects/${project}/regions/${region}/subnetworks/kuriko-tools`,
});

describe("gcp adapter (offline)", () => {
  test("tool ids map to Cloud Run service names, and nothing else is accepted", () => {
    assert.equal(serviceId("hunch"), "tool-hunch");
    for (const bad of ["Hunch", "-x", "x-", "a/b", "a".repeat(41), "", "1abc"]) assert.throws(() => serviceId(bad), bad);
  });

  test("previews are invoked with their service's address as the audience, as Cloud Run requires", () => {
    assert.equal(invokeAudience("https://r-951202cf---tool-hello-asveen3apa-nw.a.run.app"), "https://tool-hello-asveen3apa-nw.a.run.app");
    assert.equal(invokeAudience("https://tool-hello-asveen3apa-nw.a.run.app"), "https://tool-hello-asveen3apa-nw.a.run.app");
  });

  test("secret refs must be Secret Manager names, so they can't be bent into another API path", async () => {
    const calls: string[] = [];
    const adapter = createGcpAdapter({
      project: "p",
      region: "europe-west2",
      kmsKey: "k",
      toolServiceAccount: "t@p.iam.gserviceaccount.com",
      ...builderCfg("p"),
      call: async (_m, url) => (calls.push(url), { payload: { data: Buffer.from("v").toString("base64") } }) as never,
    });
    assert.equal(await adapter.secrets.read({ id: "projects/p/secrets/db" }), "v");
    assert.equal(calls[0], "https://secretmanager.googleapis.com/v1/projects/p/secrets/db/versions/latest:access");
    for (const id of ["projects/p/secrets/db/../../other", "projects/p/secrets/db:access", "db", "projects/p/locations/x/keyRings/k"])
      await assert.rejects(adapter.secrets.read({ id }), NotFoundError, id);
    await assert.rejects(adapter.secrets.read({ id: "projects/p/secrets/db", version: "1/../2" }), NotFoundError);
    assert.equal(calls.length, 1);
  });

  test("a tool's build runs off the cloudbuild network, where RUN steps could take the builder's credentials", async () => {
    const steps: unknown[] = [];
    const adapter = createGcpAdapter({
      project: "p",
      region: "europe-west2",
      kmsKey: "k",
      toolServiceAccount: "t@p.iam.gserviceaccount.com",
      ...builderCfg("p"),
      call: async (m, url, body) => {
        if (m === "POST" && url.includes("cloudbuild")) steps.push(...((body as { steps: unknown[] }).steps));
        return (url.includes("cloudbuild") ? { metadata: { build: { id: "00000000-0000-0000-0000-000000000000", status: "QUEUED" } } } : { size: "1" }) as never;
      },
    });
    await adapter.builder.start("hello", "sources/hello/0123456789abcdef.tgz");
    assert.equal(steps.length, 1);
    const { args } = steps[0] as { args: string[] };
    assert.equal(args[0], "build");
    assert.ok(!args.some((a) => a.startsWith("--network")), `build step must not choose a network: ${args.join(" ")}`);
  });

  test("a deploy leaves live traffic alone and keeps tags only on the newest previews", async () => {
    const svcName = "projects/p/locations/europe-west2/services/tool-hello";
    const rev = (id: string, minute: number) => ({ name: `${svcName}/revisions/${id}`, createTime: `2026-11-17T10:${String(minute).padStart(2, "0")}:00Z` });
    // Live: r-live (100%). Previews, oldest first: a, b, c. The traffic list isn't in age order.
    const revisions = [rev("tool-hello-live0000", 0), rev("tool-hello-aaaa0000", 1), rev("tool-hello-bbbb0000", 2), rev("tool-hello-cccc0000", 3)];
    let traffic: Record<string, unknown>[] = [
      { type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: "tool-hello-cccc0000", percent: 0, tag: "r-cccc0000" },
      { type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: "tool-hello-live0000", percent: 100, tag: "r-live0000" },
      { type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: "tool-hello-aaaa0000", percent: 0, tag: "r-aaaa0000" },
      { type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: "tool-hello-bbbb0000", percent: 0, tag: "r-bbbb0000" },
    ];
    let sent = null as Record<string, unknown>[] | null;
    let template = null as Record<string, unknown> | null;
    const adapter = createGcpAdapter({
      project: "p",
      region: "europe-west2",
      kmsKey: "k",
      toolServiceAccount: "t@p.iam.gserviceaccount.com",
      previewsKept: 2,
      ...builderCfg("p"),
      call: async (method, url, body) => {
        if (method === "PATCH") {
          sent = (body as { traffic: Record<string, unknown>[] }).traffic;
          template = (body as { template: Record<string, unknown> }).template;
          const fresh = (body as { template: { revision: string } }).template.revision;
          revisions.push(rev(fresh, 59));
          traffic = sent;
          return { name: "op", done: true } as never;
        }
        if (url.includes("/revisions")) return { revisions } as never;
        return {
          name: svcName,
          uri: "https://tool-hello-abc-nw.a.run.app",
          annotations: { "kuriko.dev/promotions": JSON.stringify(["tool-hello-live0000"]) },
          template: { containers: [{ image: "x" }] },
          traffic,
          trafficStatuses: traffic.filter((t) => t.tag).map((t) => ({ ...t, uri: `https://${t.tag}---tool-hello-abc-nw.a.run.app` })),
        } as never;
      },
    });
    const r = await adapter.runtime.deploy({ toolId: "hello", image: "europe-west2-docker.pkg.dev/p/kuriko-tools/hello@sha256:1" });
    const tags = (sent ?? []).map((t) => `${t.revision}:${t.percent}:${t.tag ?? "-"}`).sort();
    // Live keeps its 100% (and its tag); the new revision and the newest older preview (c) keep tags; a and b go.
    assert.deepEqual(tags, [`${r.id}:0:r-${r.id.split("-").at(-1)}`, "tool-hello-cccc0000:0:r-cccc0000", "tool-hello-live0000:100:r-live0000"].sort());
    assert.ok(r.previewUrl, "the new revision has its preview");
    // Every tool's traffic goes into the tools' network, which has no way out (S6).
    assert.deepEqual(template?.vpcAccess, { egress: "ALL_TRAFFIC", networkInterfaces: [{ subnetwork: "projects/p/regions/europe-west2/subnetworks/kuriko-tools" }] });
    const s = (await adapter.runtime.status("hello"))!;
    assert.equal(s.revisions.find((x) => x.id === "tool-hello-aaaa0000")?.previewUrl, "");
    assert.equal(s.live?.id, "tool-hello-live0000");
  });

  test("the adapter won't run tools without the tools' subnet (their only way out, which leads nowhere)", () => {
    const { toolSubnetwork: _, ...without } = builderCfg("p");
    assert.throws(() => createGcpAdapter({ project: "p", region: "r", kmsKey: "k", toolServiceAccount: "t", ...without } as never), /tools' subnet/);
    assert.throws(() => createGcpAdapter({ project: "p", region: "r", kmsKey: "k", toolServiceAccount: "t", ...builderCfg("p"), toolSubnetwork: "default" }), /tools' subnet/);
  });

  test("a tool's address is a tag from the pool Terraform made, and never one already taken", () => {
    const pool = ["t-1a2b3c4d", "t-5e6f7a8b"];
    const adapter = createGcpAdapter({ project: "p", region: "europe-west2", kmsKey: "k", toolServiceAccount: "t@p.iam.gserviceaccount.com", ...builderCfg("p"), toolAddressTags: pool });
    const a = adapter.addresses;
    assert.equal(a.origin("https://kuriko-gateway-919466217785.europe-west2.run.app", "t-1a2b3c4d"), "https://t-1a2b3c4d---kuriko-gateway-919466217785.europe-west2.run.app");
    assert.throws(() => a.origin("http://localhost:3939", "t-1a2b3c4d"), /isn't a Cloud Run address/);
    assert.equal(a.free(new Set()), "t-1a2b3c4d");
    assert.equal(a.free(new Set(["t-1a2b3c4d"])), "t-5e6f7a8b");
    assert.equal(a.free(new Set(pool)), null, "none left: the gateway says so instead of making one");
    assert.equal(a.isToolHost("t-1a2b3c4d---kuriko-gateway-919466217785.europe-west2.run.app"), true);
    assert.equal(a.isToolHost("T-1A2B3C4D---kuriko-gateway-919466217785.europe-west2.run.app"), true, "any case");
    for (const host of ["", "kuriko-gateway-919466217785.europe-west2.run.app", "t-1a2b3c4.x---gw.a.run.app", "x.t-1a2b3c4d---gw.a.run.app", "t-1a2b3c4d.localhost:3939"])
      assert.equal(a.isToolHost(host), false, host);
    assert.throws(() => createGcpAdapter({ project: "p", region: "europe-west2", kmsKey: "k", toolServiceAccount: "t", ...builderCfg("p"), toolAddressTags: ["evil"] }), /Not tool address tags/);
  });

  test("a source is kept under kept/, out of the cleanup rule's reach, and read from there first", async () => {
    const calls: string[] = [];
    const stored = new Map([["kept/hello/0123456789abcdef.tgz", Buffer.from("archive")]]);
    const adapter = createGcpAdapter({
      project: "p",
      region: "europe-west2",
      kmsKey: "k",
      toolServiceAccount: "t@p.iam.gserviceaccount.com",
      ...builderCfg("p"),
      call: async (m, url) => (calls.push(`${m} ${url}`), {}) as never,
      fetch: async (url) => {
        const name = decodeURIComponent(/\/o\/([^?]+)\?alt=media$/.exec(url)?.[1] ?? "");
        const body = stored.get(name);
        return body ? new Response(new Uint8Array(body)) : new Response("", { status: 404 });
      },
    });
    await adapter.builder.keep("sources/hello/0123456789abcdef.tgz");
    assert.deepEqual(calls, [
      "POST https://storage.googleapis.com/storage/v1/b/p-kuriko-sources/o/sources%2Fhello%2F0123456789abcdef.tgz/copyTo/b/p-kuriko-sources/o/kept%2Fhello%2F0123456789abcdef.tgz?ifGenerationMatch=0",
    ]);
    assert.deepEqual(await adapter.builder.source("sources/hello/0123456789abcdef.tgz"), Buffer.from("archive"));
    assert.equal(await adapter.builder.source("sources/hello/ffffffffffffffff.tgz"), null);
    for (const bad of ["kept/hello/0123456789abcdef.tgz", "sources/hello/../x.tgz", "other"]) {
      await assert.rejects(adapter.builder.keep(bad), NotFoundError, bad);
      await assert.rejects(adapter.builder.source(bad), NotFoundError, bad);
    }
  });

  test("BigQuery's identity asks for a token only for BigQuery itself, and never follows a redirect", async () => {
    const sent: { url: string; redirect?: RequestRedirect }[] = [];
    const adapter = createGcpAdapter({
      project: "p",
      region: "europe-west2",
      kmsKey: "k",
      toolServiceAccount: "t@p.iam.gserviceaccount.com",
      ...builderCfg("p"),
      call: async () => ({}) as never,
      // Stands in for the fetch that gets the gateway's token: it must not run for anything refused.
      fetch: async (url, init) => (sent.push({ url, ...(init?.redirect ? { redirect: init.redirect } : {}) }), Response.json({})),
    });
    const bq = adapter.bigquery!;
    assert.equal(bq.project, "p");
    for (const url of ["https://example.com/x", "https://bigquery.googleapis.com.example.com/x", "https://a@bigquery.googleapis.com/x", "http://bigquery.googleapis.com/x"])
      await assert.rejects(bq.fetch(url), /only calls https:\/\/bigquery\.googleapis\.com/, url);
    await assert.rejects(bq.fetch("https://bigquery.googleapis.com/x", { redirect: "follow" }), /never follows a redirect/);
    assert.deepEqual(sent, [], "nothing refused reached the token");
    await bq.fetch("https://bigquery.googleapis.com/bigquery/v2/projects/p/datasets");
    assert.deepEqual(sent, [{ url: "https://bigquery.googleapis.com/bigquery/v2/projects/p/datasets", redirect: "error" }]);
  });

  test("fromEnv reads the settings the install's Terraform sets, and names one that's missing", () => {
    const env = {
      KURIKO_GCP_PROJECT: "p",
      KURIKO_GCP_REGION: "europe-west2",
      KURIKO_GCP_KMS_KEY: "projects/p/locations/europe-west2/keyRings/kuriko/cryptoKeys/user-tokens",
      KURIKO_GCP_TOOL_SERVICE_ACCOUNT: "kuriko-tools@p.iam.gserviceaccount.com",
      KURIKO_GCP_BUILDER_SERVICE_ACCOUNT: "kuriko-builder@p.iam.gserviceaccount.com",
      KURIKO_GCP_SOURCES_BUCKET: "p-kuriko-sources",
      KURIKO_GCP_BUILD_LOGS_BUCKET: "p-kuriko-build-logs",
      KURIKO_GCP_TOOLS_REPOSITORY: "europe-west2-docker.pkg.dev/p/kuriko-tools",
      KURIKO_GCP_TOOLS_SUBNETWORK: "projects/p/regions/europe-west2/subnetworks/kuriko-tools",
      KURIKO_TOOL_ADDRESS_TAGS: "t-0000000a,t-0000000b",
    };
    const adapter = fromEnv(env);
    assert.equal(adapter.name, "gcp");
    assert.equal(adapter.bigquery?.project, "p");
    assert.equal(adapter.addresses.free(new Set(["t-0000000a"])), "t-0000000b");
    // An install with no address list yet sets the tags empty: that's set, not missing.
    assert.equal(fromEnv({ ...env, KURIKO_TOOL_ADDRESS_TAGS: "" }).addresses.free(new Set()), null);
    const { KURIKO_GCP_REGION: _, ...noRegion } = env;
    assert.throws(() => fromEnv(noRegion), /Missing required env var KURIKO_GCP_REGION/);
  });
});

// Real GCP: set KURIKO_GCP_TEST_PROJECT (and see README for the fixtures). Skipped otherwise.
const project = process.env.KURIKO_GCP_TEST_PROJECT;
if (project) {
  const region = process.env.KURIKO_GCP_TEST_REGION ?? "europe-west2";
  runAdapterContract("gcp", async () => ({
    adapter: createGcpAdapter({
      project,
      region,
      kmsKey: `projects/${project}/locations/${region}/keyRings/kuriko/cryptoKeys/user-tokens`,
      toolServiceAccount: `kuriko-tools@${project}.iam.gserviceaccount.com`,
      ...builderCfg(project, region),
      previewsKept: 2, // each deploy is a real Cloud Run change: keep the run short
      toolAddressTags: ["t-0000000a", "t-0000000b"],
    }),
    previewsKept: 2,
    gatewayUrl: `https://kuriko-gateway-123456789012.${region}.run.app`,
    secret: { ref: { id: `projects/${project}/secrets/kuriko-contract-secret` }, value: "contract-secret-value" },
    images: ["us-docker.pkg.dev/cloudrun/container/hello", "us-docker.pkg.dev/cloudrun/container/hello:latest"],
  }));
}
