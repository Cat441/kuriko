import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { NotFoundError, builderChecks, buildFrom, putUpload, sourceArchive } from "@kuriko/adapter-core";
import { AzureBuilder } from "./index.ts";
import { authedFetch } from "./http.ts";

const SUB = "00000000-1111-2222-3333-444444444444";
const RG = "kuriko";
const ACCOUNT = "acmekuriko";
const CONTAINER = "kuriko-sources";
const REGISTRY = "acmekurikotools";
const BLOB = `https://${ACCOUNT}.blob.core.windows.net`;
const LOGIN = `${REGISTRY}.azurecr.io`;
const ARM_BASE = `/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.ContainerRegistry/registries/${REGISTRY}`;
const LOG_HOST = "https://acrtaskfake.blob.core.windows.net";
const TOKENS: Record<string, string> = { "https://storage.azure.com": "storage-token", "https://management.azure.com": "arm-token" };

/** File names in a .tgz, as a build machine would see them. */
function filesIn(archive: Buffer) {
  const tar = gunzipSync(archive);
  const names: string[] = [];
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0; ) {
    const name = tar.toString("utf8", at, at + 100).replace(/\0.*$/s, "").replace(/^\.\//, "");
    const size = parseInt(tar.toString("ascii", at + 124, at + 136).replace(/\0.*$/s, "").trim() || "0", 8);
    if (name) names.push(name);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

/**
 * Azure as its REST docs describe it, for the parts the builder uses: Blob Storage (Entra tokens and
 * user-delegation SAS, checked as the service checks them), ACR quick runs through Resource Manager,
 * the registry's own token exchange and catalogue, and Microsoft's storage for run logs.
 */
function fakeAzure(o: { queued?: number; accepted?: boolean; pushTo?: string } = {}) {
  const blobs = new Map<string, Buffer>();
  const logs = new Map<string, string>();
  const runs = new Map<string, { polls: number; status: string; image?: { registry: string; repository: string; tag: string; digest: string } }>();
  const repos = new Map<string, Set<string>>();
  const keySecret = randomBytes(32);
  const calls: string[] = [];
  let keysIssued = 0;
  let now = Date.now();
  const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
  const xmlError = (status: number, code: string) => new Response(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>${code} (fake)</Message></Error>`, { status });
  const armError = (status: number, code: string) => Response.json({ error: { code, message: `${code} (fake)` } }, { status });
  const bearer = (init: RequestInit) => ((init.headers ?? {}) as Record<string, string>).authorization;
  const header = (init: RequestInit, name: string) => ((init.headers ?? {}) as Record<string, string>)[name];
  const body = async (init: RequestInit) => (init.body instanceof Uint8Array ? Buffer.from(init.body) : Buffer.from(String(init.body ?? "")));

  /** What Blob Storage does with a SAS: the signature must match exactly what was signed, for this blob, now. */
  function sasAllows(u: URL, method: string): string | null {
    const q = Object.fromEntries(u.searchParams);
    const canonical = `/blob/${ACCOUNT}${decodeURIComponent(u.pathname)}`;
    const toSign = [q.sp, q.st, q.se, canonical, q.skoid, q.sktid, q.skt, q.ske, q.sks, q.skv, "", "", "", "", q.spr, q.sv, q.sr, "", "", "", "", "", "", ""].join("\n");
    if (createHmac("sha256", keySecret).update(toSign).digest("base64") !== q.sig) return "AuthenticationFailed";
    if (q.spr !== "https" || q.sr !== "b" || q.sv !== "2022-11-02") return "AuthenticationFailed";
    if (Date.parse(q.st!) > now || Date.parse(q.se!) < now || Date.parse(q.ske!) < now) return "AuthenticationFailed";
    const ok = method === "PUT" ? /[cw]/.test(q.sp!) : method === "GET" || method === "HEAD" ? q.sp!.includes("r") : false;
    return ok ? null : "AuthorizationPermissionMismatch";
  }

  function build(sourceUrl: string, imageName: string) {
    const u = new URL(sourceUrl);
    const name = decodeURIComponent(u.pathname).replace(`/${CONTAINER}/`, "");
    const archive = !sasAllows(u, "GET") ? blobs.get(name) : undefined;
    const runId = `ca${runs.size + 1}`;
    const [repository, tag] = imageName.split(":") as [string, string];
    if (!archive || archive.includes("unpackable")) {
      // What ACR says both when it can't fetch the source and when it can't unpack it.
      runs.set(runId, { polls: 0, status: "Failed" });
      logs.set(runId, `Downloading source code...\nRun ID: ${runId} failed after 3s. Error: failed to download context. Please check if the URL is incorrect. If it has credentials, please check if they are expired\n`);
    } else if (!filesIn(archive).includes("Dockerfile")) {
      runs.set(runId, { polls: 0, status: "Failed" });
      logs.set(runId, "Sending context to registry...\nfailed to read dockerfile: open Dockerfile: no such file or directory\nRun ID: " + runId + " failed after 2s. Error: failed during run\n");
    } else {
      const digest = `sha256:${createHash("sha256").update(archive).digest("hex")}`;
      runs.set(runId, { polls: 0, status: "Succeeded", image: { registry: o.pushTo ?? LOGIN, repository, tag, digest } });
      if (!repos.has(repository)) repos.set(repository, new Set());
      repos.get(repository)!.add(digest);
      logs.set(runId, `Step 1/1 : FROM ...\nSuccessfully pushed ${LOGIN}/${imageName}\n`);
    }
    return runId;
  }
  const runJson = (runId: string) => {
    const r = runs.get(runId)!;
    const status = r.polls++ < (o.queued ?? 0) ? "Queued" : r.status;
    return { properties: { runId, status, ...(status === "Succeeded" && r.image ? { outputImages: [r.image] } : {}) } };
  };

  const fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const u = new URL(input);
    const method = init.method ?? "GET";
    calls.push(`${method} ${u.origin}${u.pathname}`);
    // Kuriko's own calls never follow redirects. (Uploads with a link are the builder machine's, not Kuriko's.)
    if (!(u.origin === BLOB && u.searchParams.has("sig"))) assert.equal(init.redirect, "error", `${method} ${u} must not follow redirects`);

    if (u.origin === BLOB) {
      if (u.pathname === "/" && u.searchParams.get("comp") === "userdelegationkey") {
        assert.equal(bearer(init), "Bearer storage-token");
        keysIssued++;
        const xml = String(init.body);
        const expiry = /<Expiry>([^<]+)<\/Expiry>/.exec(xml)![1]!;
        return new Response(`<?xml version="1.0" encoding="utf-8"?><UserDelegationKey><SignedOid>oid-1</SignedOid><SignedTid>tid-1</SignedTid><SignedStart>${/<Start>([^<]+)<\/Start>/.exec(xml)![1]}</SignedStart><SignedExpiry>${expiry}</SignedExpiry><SignedService>b</SignedService><SignedVersion>2022-11-02</SignedVersion><Value>${keySecret.toString("base64")}</Value></UserDelegationKey>`);
      }
      const name = decodeURIComponent(u.pathname).replace(`/${CONTAINER}/`, "");
      if (u.searchParams.has("sig")) {
        assert.equal(bearer(init), undefined, "a link carries no token");
        const refused = sasAllows(u, method);
        if (refused) return xmlError(403, refused);
        if (method === "PUT") {
          if (header(init, "x-ms-blob-type") !== "BlockBlob") return xmlError(400, "MissingRequiredHeader");
          if (blobs.has(name) && !u.searchParams.get("sp")!.includes("w")) return xmlError(403, "UnauthorizedBlobOverwrite"); // "c" alone: create only (what real Azure answers)
          blobs.set(name, await body(init));
          return new Response(null, { status: 201 });
        }
        const b = blobs.get(name);
        return b ? new Response(new Uint8Array(b)) : xmlError(404, "BlobNotFound");
      }
      assert.equal(bearer(init), "Bearer storage-token");
      assert.equal(header(init, "x-ms-version"), "2022-11-02");
      if (u.searchParams.get("comp") === "list") {
        const prefix = u.searchParams.get("prefix")!;
        const names = [...blobs.keys()].filter((n) => n.startsWith(prefix)).sort();
        // Two at a time, so paging is exercised.
        const from = Number(u.searchParams.get("marker") || 0);
        const page = names.slice(from, from + 2);
        const next = from + 2 < names.length ? String(from + 2) : "";
        return new Response(`<?xml version="1.0"?><EnumerationResults><Blobs>${page.map((n) => `<Blob><Name>${n}</Name><Properties/></Blob>`).join("")}</Blobs><NextMarker>${next}</NextMarker></EnumerationResults>`);
      }
      if (method === "HEAD") return blobs.has(name) ? new Response(null, { headers: { "content-length": String(blobs.get(name)!.length) } }) : new Response(null, { status: 404 });
      if (method === "GET") return blobs.has(name) ? new Response(new Uint8Array(blobs.get(name)!)) : xmlError(404, "BlobNotFound");
      if (method === "DELETE") return blobs.delete(name) ? new Response(null, { status: 202 }) : xmlError(404, "BlobNotFound");
      if (method === "PUT" && header(init, "x-ms-copy-source")) {
        assert.equal(header(init, "x-ms-copy-source-authorization"), "Bearer storage-token");
        const from = decodeURIComponent(new URL(header(init, "x-ms-copy-source")!).pathname).replace(`/${CONTAINER}/`, "");
        if (!blobs.has(from)) return xmlError(404, "CannotVerifyCopySource");
        if (header(init, "if-none-match") === "*" && blobs.has(name)) return xmlError(409, "BlobAlreadyExists");
        blobs.set(name, blobs.get(from)!);
        return new Response(null, { status: 201 });
      }
      return xmlError(400, "UnsupportedFake");
    }

    if (u.origin === "https://management.azure.com") {
      assert.equal(bearer(init), "Bearer arm-token");
      assert.equal(u.searchParams.get("api-version"), "2019-06-01-preview");
      if (u.pathname === `${ARM_BASE}/scheduleRun` && method === "POST") {
        const req = JSON.parse(String(init.body)) as { type: string; imageNames: string[]; sourceLocation: string; isPushEnabled: boolean; dockerFilePath: string };
        assert.equal(req.type, "DockerBuildRequest");
        assert.equal(req.dockerFilePath, "Dockerfile");
        assert.equal(req.imageNames.length, 1);
        const runId = build(req.sourceLocation, req.imageNames[0]!);
        if (o.accepted) return new Response(null, { status: 202, headers: { location: `https://management.azure.com/subscriptions/${SUB}/providers/Microsoft.ContainerRegistry/locations/uksouth/operationResults/${runId}?api-version=2019-06-01-preview`, "retry-after": "1" } });
        return Response.json(runJson(runId));
      }
      let m = /\/locations\/uksouth\/operationResults\/(\w+)$/.exec(u.pathname);
      if (m && method === "GET") return Response.json(runJson(m[1]!));
      m = new RegExp(`^${ARM_BASE}/runs/(\\w+)(/listLogSasUrl)?$`).exec(u.pathname);
      if (m && runs.has(m[1]!)) return m[2] ? Response.json({ logLink: `${LOG_HOST}/logs/${m[1]}/rawtext.log?sv=2019&sig=fake` }) : Response.json(runJson(m[1]!));
      return armError(404, "ResourceNotFound");
    }

    if (u.origin === LOG_HOST) {
      assert.equal(bearer(init), undefined, "Kuriko's token never goes to Microsoft's log storage");
      const runId = /^\/logs\/(\w+)\//.exec(u.pathname)?.[1];
      return runId && logs.has(runId) ? new Response(logs.get(runId)) : xmlError(404, "BlobNotFound");
    }

    if (u.origin === `https://${LOGIN}`) {
      if (u.pathname === "/oauth2/exchange") {
        const f = new URLSearchParams(String(init.body));
        assert.equal(f.get("access_token"), "arm-token");
        assert.equal(f.get("service"), LOGIN);
        return Response.json({ refresh_token: "acr-refresh" });
      }
      if (u.pathname === "/oauth2/token") {
        const f = new URLSearchParams(String(init.body));
        assert.equal(f.get("refresh_token"), "acr-refresh");
        return Response.json({ access_token: `acr:${f.get("scope")}` });
      }
      let m = /^\/acr\/v1\/([a-z0-9-]+)\/_manifests$/.exec(u.pathname);
      if (m && method === "GET") {
        assert.equal(bearer(init), `Bearer acr:repository:${m[1]}:metadata_read`);
        const digests = [...(repos.get(m[1]!) ?? [])];
        if (!repos.has(m[1]!)) return Response.json({ errors: [{ code: "NAME_UNKNOWN" }] }, { status: 404 });
        // One per page, so paging is exercised.
        const from = Number(u.searchParams.get("last") || 0);
        const next = from + 1 < digests.length ? { link: `</acr/v1/${m[1]}/_manifests?last=${from + 1}&n=1>; rel="next"` } : undefined;
        return Response.json({ manifests: digests.slice(from, from + 1).map((digest) => ({ digest })) }, next ? { headers: next } : {});
      }
      m = /^\/acr\/v1\/([a-z0-9-]+)$/.exec(u.pathname);
      if (m && method === "DELETE") {
        assert.equal(bearer(init), `Bearer acr:repository:${m[1]}:delete`);
        return repos.delete(m[1]!) ? new Response(null, { status: 202 }) : Response.json({ errors: [{ code: "NAME_UNKNOWN" }] }, { status: 404 });
      }
      return Response.json({ errors: [{ code: "NOT_FOUND" }] }, { status: 404 });
    }

    throw new Error(`the fake Azure doesn't answer ${method} ${u}`);
  }) as typeof globalThis.fetch;

  const tokensAsked: string[] = [];
  const token = async (resource: string) => (tokensAsked.push(resource), TOKENS[resource] ?? assert.fail(`no token for ${resource}`));
  const builder = new AzureBuilder({ subscription: SUB, resourceGroup: RG, registry: REGISTRY, storageAccount: ACCOUNT, sourcesContainer: CONTAINER, token, fetch, now: () => now });
  return { builder, fetch, blobs, logs, repos, calls, tokensAsked, keysIssued: () => keysIssued, tick: (ms: number) => (now += ms) };
}

/** putUpload uses the global fetch, as a builder's machine would; point it at the fake while these run. */
function withGlobalFetch(f: () => typeof fetch) {
  const real = globalThis.fetch;
  before(() => void (globalThis.fetch = (...a: Parameters<typeof fetch>) => f()(...a)));
  after(() => void (globalThis.fetch = real));
}

describe("azure builder (offline)", () => {
  let current: ReturnType<typeof fakeAzure>;
  const fresh = (o?: Parameters<typeof fakeAzure>[0]) => (current = fakeAzure(o));
  withGlobalFetch(() => current.fetch);

  test("builds keep the contract's guarantees", async () => {
    const { builder } = fresh();
    const image = await builderChecks.buildsByDigest(builder, "crm", "node:24-slim");
    assert.match(image, new RegExp(`^${LOGIN}/crm@sha256:`));
    await builderChecks.failedBuildSaysWhy(fresh().builder, "crm");
    await builderChecks.uploadTakesNothingBefore(fresh().builder, "crm");
    await builderChecks.keptSourceReadsBack(fresh().builder, "crm");
    await builderChecks.forgetRemovesOnlyItsOwn(fresh().builder, "crm", "node:24-slim");
  });

  test("an upload link creates its one blob, once, and does nothing else", async () => {
    const { builder, blobs } = fresh();
    const up = await builder.createUpload("crm");
    assert.match(up.sourceId, /^sources\/crm\/[0-9a-f]{16}\.tgz$/);
    assert.equal(new URL(up.url).searchParams.get("sp"), "c");
    assert.equal(up.headers["x-ms-blob-type"], "BlockBlob");
    assert.ok(up.expiresAt.getTime() - Date.now() <= 30 * 60_000 + 1000);

    const archive = sourceArchive({ Dockerfile: "FROM scratch\n" });
    await putUpload(up, archive);
    // Once there, the link can't replace it, or read it back.
    const again = await fetch(up.url, { method: "PUT", headers: up.headers, body: new Uint8Array(sourceArchive({ Dockerfile: "FROM evil\n" })) });
    assert.equal(again.status, 403);
    assert.equal((await fetch(up.url)).status, 403);
    assert.deepEqual(blobs.get(up.sourceId), archive);

    // Nor can it write anywhere else, even next door.
    const other = up.url.replace(/[0-9a-f]{16}\.tgz/, "0000000000000000.tgz");
    assert.equal((await fetch(other, { method: "PUT", headers: up.headers, body: "x" })).status, 403);
  });

  test("links stop working when they say, and never outlive the key that signed them", async () => {
    const az = fresh();
    const up = await az.builder.createUpload("crm");
    az.tick(31 * 60_000);
    assert.equal((await fetch(up.url, { method: "PUT", headers: up.headers, body: "x" })).status, 403);

    // One delegation key serves many links, until it's close to running out.
    await az.builder.createUpload("crm");
    assert.equal(az.keysIssued(), 1);
    az.tick(21 * 3_600_000);
    const late = await az.builder.createUpload("crm");
    assert.equal(az.keysIssued(), 1, "the day-long key still has 2h+ left");
    assert.ok(Date.parse(new URL(late.url).searchParams.get("se")!) <= Date.parse(new URL(late.url).searchParams.get("ske")!));
    az.tick(2 * 3_600_000);
    await az.builder.createUpload("crm");
    assert.equal(az.keysIssued(), 2, "renewed with under 2h left");
  });

  test("a build starts only from this tool's own upload", async () => {
    const { builder } = fresh();
    const up = await builder.createUpload("crm");
    await putUpload(up, sourceArchive({ Dockerfile: "FROM scratch\n" }));
    await assert.rejects(builder.start("billing", up.sourceId), NotFoundError);
    await assert.rejects(builder.start("crm", up.sourceId.replace("sources/", "kept/")), NotFoundError);
    await assert.rejects(builder.createUpload("../crm"), NotFoundError);
    await assert.rejects(builder.createUpload("Crm"), NotFoundError);
    await assert.rejects(builder.status("../runs"), NotFoundError);
  });

  test("a queued build is running until ACR says otherwise; ARM's accepted-then-poll answer works too", async () => {
    let az = fresh({ queued: 2 });
    let up = await az.builder.createUpload("crm");
    await putUpload(up, sourceArchive({ Dockerfile: "FROM scratch\n" }));
    const b = await az.builder.start("crm", up.sourceId);
    assert.deepEqual(b, { id: "ca1", state: "running" });
    assert.equal((await az.builder.status(b.id)).state, "running");
    assert.equal((await az.builder.status(b.id)).state, "succeeded");

    az = fresh({ accepted: true });
    up = await az.builder.createUpload("crm");
    await putUpload(up, sourceArchive({ Dockerfile: "FROM scratch\n" }));
    assert.equal((await az.builder.start("crm", up.sourceId)).state, "succeeded");
    assert.ok(az.calls.some((c) => c.includes("/operationResults/")));
  });

  test("when ACR can't take the source, the log says how to pack it", async () => {
    const { builder } = fresh();
    const up = await builder.createUpload("crm");
    await putUpload(up, Buffer.from("unpackable"));
    const b = await builder.start("crm", up.sourceId);
    assert.equal(b.state, "failed");
    assert.match(b.log ?? "", /failed to download context[\s\S]*tar --no-xattrs[\s\S]*Build failed$/);
  });

  test("an image ACR reports in another registry doesn't count as built", async () => {
    const { builder } = fresh({ pushTo: "someoneelse.azurecr.io" });
    const b = await buildFrom(builder, "crm", sourceArchive({ Dockerfile: "FROM scratch\n" }));
    assert.equal(b.state, "failed");
    assert.match(b.log ?? "", /Build succeeded/);
  });

  test("the build log comes from Microsoft's blob storage without Kuriko's token, and from nowhere else", async () => {
    const az = fresh();
    const b = await buildFrom(az.builder, "crm", sourceArchive({ "index.js": "" }));
    assert.match(await az.builder.log(b.id), /no such file/);
    assert.ok(az.calls.includes(`GET ${LOG_HOST}/logs/${b.id}/rawtext.log`));

    // A log link anywhere else isn't fetched at all.
    for (const link of ["https://evil.example/logs/x", "http://x.blob.core.windows.net/l", "https://a:b@x.blob.core.windows.net/l", "https://blob.core.windows.net.evil.example/l"]) {
      const builder = new AzureBuilder({
        subscription: SUB, resourceGroup: RG, registry: REGISTRY, storageAccount: ACCOUNT, sourcesContainer: CONTAINER,
        token: async (r) => TOKENS[r]!,
        fetch: (async (input: string | URL, init?: RequestInit) => {
          const u = new URL(input);
          if (u.pathname.endsWith("/listLogSasUrl")) return Response.json({ logLink: link });
          return assert.fail(`fetched ${u}`) as never;
        }) as typeof fetch,
      });
      assert.equal(await builder.log("ca1"), "", link);
    }
  });

  test("Kuriko's tokens only go to its own storage account, registry, and registry's Resource Manager paths", async () => {
    let asked = 0;
    const arm = authedFetch({
      token: async () => (asked++, "t"),
      resource: "https://management.azure.com",
      allowed: (u) => u.origin === "https://management.azure.com" && u.pathname.startsWith(`${ARM_BASE}/`),
      refusal: (u) => `refused ${u}`,
      fetch: (async () => assert.fail("not sent")) as unknown as typeof fetch,
    });
    for (const u of [`https://management.azure.com${ARM_BASE}x/runs`, `https://management.azure.com/subscriptions/${SUB}/resourceGroups/${RG}`, `http://management.azure.com${ARM_BASE}/runs`, `https://evil.example${ARM_BASE}/runs`])
      await assert.rejects(arm(u), /refused/);
    assert.equal(asked, 0, "refused before a token is asked for");

    // The registry's next-page link can't lead its token anywhere else.
    const az = fresh();
    const sent: string[] = [];
    const builder = new AzureBuilder({
      subscription: SUB, resourceGroup: RG, registry: REGISTRY, storageAccount: ACCOUNT, sourcesContainer: CONTAINER,
      token: async (r) => TOKENS[r]!,
      fetch: (async (input: string | URL, init?: RequestInit) => {
        const u = new URL(input);
        sent.push(u.origin);
        if (u.pathname.endsWith("/_manifests")) return Response.json({ manifests: [{ digest: "sha256:aa" }] }, { headers: { link: '<https://evil.example/acr/v1/crm/_manifests?last=1>; rel="next"' } });
        return az.fetch(input, init);
      }) as typeof fetch,
    });
    await assert.rejects(builder.images("crm"), /only calls its own registry/);
    assert.deepEqual([...new Set(sent)], [`https://${LOGIN}`], "every call went to this registry, none to the page link's host");
  });

  test("keeping copies to kept/, which the cleanup rule never reaches, and never replaces what's kept", async () => {
    const { builder, blobs } = fresh();
    const up = await builder.createUpload("crm");
    const archive = sourceArchive({ Dockerfile: "FROM scratch\n" });
    await putUpload(up, archive);
    await builder.keep(up.sourceId);
    const keptName = up.sourceId.replace("sources/", "kept/");
    assert.deepEqual(blobs.get(keptName), archive);
    blobs.delete(up.sourceId); // the 3-day rule runs
    blobs.set(up.sourceId, Buffer.from("not the same"));
    await builder.keep(up.sourceId);
    assert.deepEqual(await builder.source(up.sourceId), archive, "kept/ wins, and isn't replaced");
  });
});

// Real Azure: set KURIKO_AZURE_TEST_BUILDER to "<subscription>/<resource group>/<registry>/<storage account>/<container>"
// (see README for the fixtures). Skipped otherwise. Tokens come from the signed-in az account.
const realBuilder = process.env.KURIKO_AZURE_TEST_BUILDER;
if (realBuilder) {
  describe("azure builder (real)", () => {
    const [subscription, resourceGroup, registry, storageAccount, sourcesContainer] = realBuilder.split("/") as [string, string, string, string, string];
    const builder = new AzureBuilder({ subscription, resourceGroup, registry, storageAccount, sourcesContainer });
    const id = () => `contract-${Math.random().toString(36).slice(2, 10)}`;
    const run = (name: string, fn: (toolId: string) => Promise<unknown>) =>
      test(name, async () => {
        const toolId = id();
        try {
          await fn(toolId);
        } finally {
          await builder.forget(toolId).catch(() => {});
        }
      });

    run("builds by digest", (t) => builderChecks.buildsByDigest(builder, t, "node:24-slim"));
    run("a tool's build gets no cloud identity", (t) => builderChecks.buildHasNoIdentity(builder, t));
    run("a build that fails says why", (t) => builderChecks.failedBuildSaysWhy(builder, t));
    run("an upload URL takes nothing before it is used", (t) => builderChecks.uploadTakesNothingBefore(builder, t));
    run("a kept source reads back exactly as uploaded", (t) => builderChecks.keptSourceReadsBack(builder, t));
    run("forgetting a tool removes only its own", (t) => builderChecks.forgetRemovesOnlyItsOwn(builder, t, "node:24-slim"));
    run("an upload link can't replace or read what it made", async (t) => {
      const up = await builder.createUpload(t);
      await putUpload(up, sourceArchive({ Dockerfile: "FROM scratch\n" }));
      assert.equal((await fetch(up.url, { method: "PUT", headers: up.headers, body: "x" })).status, 403);
      assert.equal((await fetch(up.url)).status, 403);
    });
  });
}
