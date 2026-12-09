import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createECDH, generateKeyPairSync, randomBytes, createPublicKey, type KeyObject } from "node:crypto";
import { NotFoundError, runtimeChecks } from "@kuriko/adapter-core";
import { validToken } from "@kuriko/doorman";
import { containerAppsApi } from "./arm.ts";
import { InvokeSigner } from "./invoke.ts";
import { appName, AzureRuntime } from "./runtime.ts";
import { createVaultCall } from "./vault.ts";

const SUB = "00000000-1111-2222-3333-444444444444";
const RG = "kuriko-tools";
const ENV = "kuriko-tools-env";
const DOMAIN = "brave-sea-1a2b3c4d.uksouth.azurecontainerapps.io";
const BASE = `/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.App`;
const VAULT = "https://acme-kuriko.vault.azure.net";
const REGISTRY = "acmekurikotools.azurecr.io";
const IMAGES: [string, string] = [`${REGISTRY}/crm@sha256:${"a".repeat(64)}`, `${REGISTRY}/crm@sha256:${"b".repeat(64)}`];

/** ECDSA P-256 over a digest Key Vault is handed (Node signs only messages, which it hashes itself). */
function signDigest(privateKey: KeyObject, digest: Buffer): Buffer {
  const n = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
  const big = (b: Buffer) => BigInt(`0x${b.toString("hex") || "0"}`);
  const d = big(Buffer.from(privateKey.export({ format: "jwk" }).d!, "base64url"));
  const z = big(digest);
  const inv = (a: bigint) => {
    let [t, newT, r, newR] = [0n, 1n, n, ((a % n) + n) % n];
    while (newR) {
      const q = r / newR;
      [t, newT] = [newT, t - q * newT];
      [r, newR] = [newR, r - q * newR];
    }
    return ((t % n) + n) % n;
  };
  for (;;) {
    const kb = randomBytes(32);
    const k = big(kb) % n;
    if (!k) continue;
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(Buffer.from(k.toString(16).padStart(64, "0"), "hex"));
    const r = big(ecdh.getPublicKey().subarray(1, 33)) % n;
    const s = (inv(k) * (z + r * d)) % n;
    if (!r || !s) continue;
    return Buffer.concat([Buffer.from(r.toString(16).padStart(64, "0"), "hex"), Buffer.from(s.toString(16).padStart(64, "0"), "hex")]);
  }
}

/** Kuriko's vault, with the invoke key (EC P-256, with versions). */
function fakeVault() {
  const versions = new Map<string, { publicKey: KeyObject; privateKey: KeyObject; enabled: boolean }>();
  let current = "";
  const rotate = () => {
    current = randomBytes(16).toString("hex");
    versions.set(current, { ...generateKeyPairSync("ec", { namedCurve: "P-256" }), enabled: true });
  };
  rotate();
  const key = `${VAULT}/keys/kuriko-tool-invoke`;
  let signs = 0;
  const fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const u = new URL(input);
    const path = `${u.origin}${u.pathname}`;
    const jwk = (v: string) => {
      const { x, y } = versions.get(v)!.publicKey.export({ format: "jwk" });
      return { kid: `${key}/${v}`, kty: "EC", crv: "P-256", x, y, key_ops: ["sign", "verify"] };
    };
    if (path === key && !init.method) return Response.json({ key: jwk(current) });
    if (path === key && init.method === "GET") return Response.json({ key: jwk(current) });
    if (path === `${key}/versions`) return Response.json({ value: [...versions].map(([v, k]) => ({ kid: `${key}/${v}`, attributes: { enabled: k.enabled } })) });
    const rest = path.startsWith(`${key}/`) ? path.slice(key.length + 1) : "";
    let m = /^([0-9a-f]{32})$/.exec(rest);
    if (m && versions.has(m[1]!)) return Response.json({ key: jwk(m[1]!) });
    m = /^([0-9a-f]{32})\/sign$/.exec(rest);
    if (m && init.method === "POST") {
      signs++;
      const body = JSON.parse(String(init.body)) as { alg: string; value: string };
      assert.equal(body.alg, "ES256");
      return Response.json({ kid: `${key}/${m[1]}`, value: signDigest(versions.get(m[1]!)!.privateKey, Buffer.from(body.value, "base64url")).toString("base64url") });
    }
    return Response.json({ error: { code: "NotFound", message: path } }, { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, rotate, versions, signs: () => signs, current: () => current };
}

type App = Record<string, any>;
/**
 * Container Apps as Resource Manager describes it: a revision is made when the template changes, and
 * only then; traffic must name active revisions of the app and add up to 100; an If-Match that isn't
 * the current etag fails; changes finish later, through an operation status address.
 */
function fakeArm(now = () => Date.now()) {
  const apps = new Map<string, { app: App; etag: string; revisions: { name: string; createdTime: string; active: boolean; template: App }[] }>();
  const bodies: App[] = [];
  const calls: string[] = [];
  const err = (status: number, code: string) => Response.json({ error: { code, message: code } }, { status });
  let clock = 0;
  const fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const u = new URL(input);
    const method = init.method ?? "GET";
    calls.push(`${method} ${u.pathname}`);
    assert.equal((init.headers as Record<string, string>).authorization, "Bearer arm-token");
    assert.equal(init.redirect, "error");
    if (u.pathname.includes("/operationStatuses/")) return Response.json({ status: "Succeeded" });
    assert.equal(u.searchParams.get("api-version"), "2024-03-01");
    const done = () => ({ "azure-asyncoperation": `https://management.azure.com/subscriptions/${SUB}/providers/Microsoft.App/locations/uksouth/operationStatuses/${randomBytes(4).toString("hex")}?api-version=2024-03-01` });
    if (u.pathname === `${BASE}/managedEnvironments/${ENV}`) return Response.json({ properties: { defaultDomain: DOMAIN } });
    let m = new RegExp(`^${BASE}/containerApps/([a-z0-9-]+)$`).exec(u.pathname);
    if (m) {
      const name = m[1]!;
      const cur = apps.get(name);
      if (method === "GET") return cur ? Response.json(cur.app, { headers: { etag: cur.etag } }) : err(404, "ContainerAppNotFound");
      if (method === "DELETE") return cur ? (apps.delete(name), new Response(null, { status: 202, headers: done() })) : err(404, "ContainerAppNotFound");
      if (method === "PUT") {
        const body = JSON.parse(String(init.body)) as App;
        bodies.push(body);
        const ifMatch = (init.headers as Record<string, string>)["if-match"];
        if (cur && ifMatch && ifMatch !== cur.etag) return err(412, "PreconditionFailed");
        const revisions = cur?.revisions ?? [];
        const template = body.properties.template;
        const last = revisions.at(-1)?.template;
        if (!last || JSON.stringify(last) !== JSON.stringify(template)) {
          const rev = `${name}--${template.revisionSuffix}`;
          if (revisions.some((r) => r.name === rev)) return err(400, "RevisionSuffixAlreadyExists");
          revisions.push({ name: rev, createdTime: new Date(now() + clock++ * 1000).toISOString(), active: true, template });
        }
        const traffic = body.properties.configuration.ingress.traffic as App[];
        if (traffic.reduce((a, t) => a + t.weight, 0) !== 100) return err(400, "TrafficWeightsMustAddTo100");
        for (const t of traffic) {
          if (t.latestRevision) return err(400, "Unexpected");
          const r = revisions.find((x) => x.name === t.revisionName);
          if (!r) return err(400, "RevisionNotFound");
          if (!r.active && t.weight > 0) return err(400, "RevisionNotActive");
        }
        const labels = traffic.filter((t) => t.label).map((t) => t.label);
        if (new Set(labels).size !== labels.length) return err(400, "DuplicateLabel");
        // Revisions with no traffic and no label are deactivated, as when Azure tidies up.
        for (const r of revisions) if (!traffic.some((t) => t.revisionName === r.name)) r.active = false;
        const { secrets: _s, ...configuration } = body.properties.configuration;
        const app = { ...body, id: `${BASE}/containerApps/${name}`, name, properties: { ...body.properties, configuration: { ...configuration, ingress: { ...configuration.ingress, fqdn: `${name}.${DOMAIN}` } } } };
        apps.set(name, { app, etag: `"${randomBytes(4).toString("hex")}"`, revisions });
        return Response.json(app, { status: 201, headers: done() });
      }
    }
    m = new RegExp(`^${BASE}/containerApps/([a-z0-9-]+)/revisions$`).exec(u.pathname);
    if (m && method === "GET") {
      const all = apps.get(m[1]!)?.revisions ?? [];
      const from = Number(u.searchParams.get("$skiptoken") ?? 0);
      const page = all.slice(from, from + 2);
      return Response.json({
        value: page.map((r) => ({ name: r.name, properties: { createdTime: r.createdTime, active: r.active, template: r.template } })),
        ...(from + 2 < all.length ? { nextLink: `https://management.azure.com${u.pathname}?api-version=2024-03-01&$skiptoken=${from + 2}` } : {}),
      });
    }
    m = new RegExp(`^${BASE}/containerApps/([a-z0-9-]+)/revisions/([a-z0-9-]+)/activate$`).exec(u.pathname);
    if (m && method === "POST") {
      const r = apps.get(m[1]!)?.revisions.find((x) => x.name === m![2]);
      if (!r) return err(404, "RevisionNotFound");
      r.active = true;
      return new Response(null, { status: 200 });
    }
    return err(404, "NotFound");
  }) as typeof globalThis.fetch;
  return { fetch, apps, bodies, calls, bump: (name: string) => (apps.get(name)!.etag = '"changed-elsewhere"') };
}

function setup(o: { previewsKept?: number } = {}) {
  const arm = fakeArm();
  const vault = fakeVault();
  const signer = new InvokeSigner(createVaultCall(async () => "vault-token", [VAULT], vault.fetch), VAULT, "kuriko-tool-invoke");
  const api = containerAppsApi({ subscription: SUB, resourceGroup: RG, token: async (r) => (assert.equal(r, "https://management.azure.com"), "arm-token"), fetch: arm.fetch, pollMs: 1 });
  const rt = new AzureRuntime(api, signer, {
    location: "uksouth",
    environment: ENV,
    gatewaySubnet: "10.20.0.0/27",
    registry: REGISTRY,
    pullCredential: async () => ({ username: "kuriko-pull", password: "pull-secret-value" }),
    doormanImage: `${REGISTRY}/kuriko/doorman:1.2.3`,
    ...(o.previewsKept ? { previewsKept: o.previewsKept } : {}),
  });
  return { rt, arm, vault, signer };
}

const id = () => `t${randomBytes(3).toString("hex")}`;

describe("azure runtime (offline)", () => {
  test("revisions keep the contract's guarantees", async () => {
    await runtimeChecks.deployKeepsTraffic(setup().rt, id(), IMAGES);
    await runtimeChecks.promoteAndRollback(setup().rt, id(), IMAGES);
    await runtimeChecks.rollbackNeedsAnEarlierRevision(setup().rt, id(), IMAGES);
    await runtimeChecks.promotingUnknownFails(setup().rt, id(), IMAGES);
    await runtimeChecks.oldPreviewsRetire(setup({ previewsKept: 2 }).rt, id(), IMAGES, 2);
    await runtimeChecks.destroyRemoves(setup().rt, id(), IMAGES);
  });

  test("before the first publish, the tool's address serves the placeholder: a doorman with nothing behind it", async () => {
    const { rt, arm } = setup();
    await rt.deploy({ toolId: "crm", image: IMAGES[0] });
    const app = arm.apps.get("tool-crm")!;
    const live = app.app.properties.configuration.ingress.traffic.find((t: App) => t.weight === 100);
    assert.equal(live.revisionName, "tool-crm--placeholder");
    const placeholder = app.revisions.find((r) => r.name === "tool-crm--placeholder")!.template;
    assert.deepEqual(placeholder.containers.map((c: App) => c.name), ["doorman"]);
    assert.ok(!placeholder.containers[0].env.some((e: App) => e.name === "KURIKO_DOORMAN_UPSTREAM_PORT"));
    assert.equal((await rt.status("crm"))!.revisions.length, 1, "the placeholder isn't one of the tool's revisions");
  });

  test("a tool's app: reachable from the gateway's subnet only, no identity, the pull password never given to a container", async () => {
    const { rt, arm } = setup();
    await rt.deploy({ toolId: "crm", image: IMAGES[0], env: { KURIKO_TOOL_ID: "crm" } });
    for (const body of arm.bodies) {
      assert.equal(body.identity, undefined, "no identity of any kind");
      const c = body.properties.configuration;
      assert.equal(c.activeRevisionsMode, "Multiple");
      assert.deepEqual(c.ingress.ipSecurityRestrictions, [{ name: "kuriko-gateway", ipAddressRange: "10.20.0.0/27", action: "Allow" }]);
      assert.equal(c.ingress.targetPort, 8080, "requests reach the doorman first");
      assert.equal(c.ingress.allowInsecure, false);
      assert.deepEqual(c.registries, [{ server: REGISTRY, username: "kuriko-pull", passwordSecretRef: "registry-pull" }]);
      assert.doesNotMatch(JSON.stringify(body.properties.template), /pull-secret-value|registry-pull|secretRef/);
      assert.ok(!c.ingress.traffic.some((t: App) => t.latestRevision), "traffic is always pinned to named revisions");
    }
    const tpl = arm.bodies.at(-1)!.properties.template;
    const tool = tpl.containers.find((c: App) => c.name === "tool");
    assert.equal(tool.image, IMAGES[0]);
    assert.deepEqual(tool.env, [{ name: "KURIKO_TOOL_ID", value: "crm" }, { name: "PORT", value: "8081" }]);
    assert.equal(tpl.containers.find((c: App) => c.name === "doorman").image, `${REGISTRY}/kuriko/doorman:1.2.3`);
  });

  test("the gateway's token opens this tool's doorman (live or preview), and no other tool's", async () => {
    const { rt, arm } = setup();
    const rev = await rt.deploy({ toolId: "crm", image: IMAGES[0] });
    assert.ok(rev.previewUrl.endsWith(`.${DOMAIN}`), rev.previewUrl);
    assert.match(rev.previewUrl.slice(0, -DOMAIN.length - 1), /^https:\/\/tool-crm---r-[0-9a-f]{8}$/);
    const url = (await rt.promote("crm", rev.id)).url;
    assert.equal(url, `https://tool-crm.${DOMAIN}`);
    const door = arm.apps.get("tool-crm")!.revisions.at(-1)!.template.containers.find((c: App) => c.name === "doorman");
    const env = Object.fromEntries(door.env.map((e: App) => [e.name, e.value]));
    assert.equal(env.KURIKO_DOORMAN_TOOL, "tool-crm", "tokens name the app");
    const keys = new Map(Object.entries(JSON.parse(env.KURIKO_DOORMAN_KEYS) as Record<string, object>).map(([k, jwk]) => [k, createPublicKey({ key: jwk as never, format: "jwk" })]));
    const nowS = Math.floor(Date.now() / 1000);
    for (const u of [url, rev.previewUrl, `${url}/t/crm/page?x=1`]) {
      const token = (await rt.invokeHeaders(u))["x-kuriko-invoke"];
      assert.ok(validToken(token, "tool-crm", keys, nowS), `${u}'s token opens crm`);
      assert.ok(!validToken(token, "tool-billing", keys, nowS), `${u}'s token doesn't open billing`);
    }
  });

  test("invoke tokens are only for tools' addresses in the tools' environment", async () => {
    const { rt } = setup();
    for (const u of [
      `https://kuriko-gateway.${DOMAIN}/`,
      `https://tool-crm.other-env-1a2b.uksouth.azurecontainerapps.io/`,
      `https://tool-crm.${DOMAIN}.evil.example/`,
      `http://tool-crm.${DOMAIN}/`,
      `https://tool-crm---r-1a2b3c4d---r-1a2b3c4d.${DOMAIN}/`,
      `https://tool-a--b.${DOMAIN}/`,
      `https://tool-crm---latest.${DOMAIN}/`,
    ])
      await assert.rejects(rt.invokeHeaders(u), /Not a tool's address/, u);
  });

  test("tokens are kept per tool and signed again before they run out", async () => {
    const vault = fakeVault();
    let now = Date.now();
    const signer = new InvokeSigner(createVaultCall(async () => "vault-token", [VAULT], vault.fetch), VAULT, "kuriko-tool-invoke", () => now);
    const a = await signer.token("crm");
    assert.equal(await signer.token("crm"), a);
    assert.notEqual(await signer.token("billing"), a);
    assert.equal(vault.signs(), 2);
    now += 7 * 60_000;
    assert.equal(await signer.token("crm"), a, "seven minutes in, still more than two left");
    now += 2 * 60_000;
    assert.notEqual(await signer.token("crm"), a, "under two minutes left: a new one");
    assert.equal(vault.signs(), 3);
  });

  test("a doorman deployed after the key rotates accepts both versions", async () => {
    const { signer, vault } = setup();
    const before = await signer.publicKeys();
    vault.rotate();
    const after = await signer.publicKeys();
    assert.equal(Object.keys(before).length, 1);
    assert.deepEqual(Object.keys(after).sort(), [...vault.versions.keys()].sort());
    vault.versions.get(Object.keys(before)[0]!)!.enabled = false;
    assert.deepEqual(Object.keys(await signer.publicKeys()), [vault.current()], "a disabled version isn't handed out");
  });

  test("a change someone else made in between fails rather than being overwritten", async () => {
    const { rt, arm } = setup();
    await rt.deploy({ toolId: "crm", image: IMAGES[0] });
    const r2 = await rt.deploy({ toolId: "crm", image: IMAGES[1] });
    const realFetch = arm.fetch;
    // Someone changes the app between Kuriko reading it and writing it.
    let bumped = false;
    const rtRace = new AzureRuntime(
      containerAppsApi({
        subscription: SUB, resourceGroup: RG, token: async () => "arm-token", pollMs: 1,
        fetch: (async (input: string | URL, init?: RequestInit) => {
          if (init?.method === "PUT" && !bumped) (bumped = true), arm.bump("tool-crm");
          return realFetch(input, init);
        }) as typeof fetch,
      }),
      new InvokeSigner(createVaultCall(async () => "vault-token", [VAULT], fakeVault().fetch), VAULT, "kuriko-tool-invoke"),
      { location: "uksouth", environment: ENV, gatewaySubnet: "10.20.0.0/27", registry: REGISTRY, pullCredential: async () => ({ username: "u", password: "p" }), doormanImage: `${REGISTRY}/kuriko/doorman:1` },
    );
    await assert.rejects(rtRace.promote("crm", r2.id), /412|PreconditionFailed/);
  });

  test("Resource Manager is only called for Container Apps in the tools' resource group", async () => {
    let asked = 0;
    const api = containerAppsApi({ subscription: SUB, resourceGroup: RG, token: async () => (asked++, "t"), fetch: (async () => assert.fail("not sent")) as unknown as typeof fetch });
    for (const path of ["/../../../otherGroup/providers/Microsoft.App/containerApps/x", "/../../../../providers/Microsoft.Authorization/roleAssignments"])
      await assert.rejects(api.call("GET", path), /Kuriko only calls Resource Manager for its tools/);
    assert.equal(asked, 0, "refused before a token is asked for");
    assert.throws(() => setup().rt && new AzureRuntime(api, setup().signer, { location: "uksouth", environment: ENV, gatewaySubnet: "10.20.0.0/27", registry: REGISTRY, pullCredential: async () => ({ username: "u", password: "p" }), doormanImage: "docker.io/someone/doorman" }), /must be in the tools' registry/);
  });

  test("every id Kuriko allows gets a valid app name of its own; nothing else is accepted", async () => {
    assert.equal(appName("crm"), "tool-crm");
    assert.equal(appName("a".repeat(27)), `tool-${"a".repeat(27)}`);
    const names = ["a".repeat(28), "a".repeat(40), "quarterly-sales-forecast-for-emea", "crm--x", "crm---r-1a2b3c4d", "a-".repeat(19) + "a"].map(appName);
    for (const n of names) assert.match(n, /^(?!.*--)tool-[a-z0-9-]{0,26}[a-z0-9]$/, n);
    assert.ok(names.every((n) => n.length <= 32));
    assert.equal(new Set(names).size, names.length, "each id its own app");
    assert.notEqual(appName("a".repeat(39)), appName("a".repeat(40)), "ids that start the same still differ");

    const { rt, arm } = setup();
    const long = "quarterly-sales-forecast-for-emea";
    const rev = await rt.deploy({ toolId: long, image: IMAGES[0] });
    assert.equal(arm.apps.get(appName(long))!.app.tags["kuriko-tool"], long);
    assert.ok((await rt.invokeHeaders(rev.previewUrl))["x-kuriko-invoke"]);
    // An app with this name that's another tool's is never touched.
    arm.apps.get(appName(long))!.app.tags["kuriko-tool"] = "someone-else";
    await assert.rejects(rt.deploy({ toolId: long, image: IMAGES[1] }), /belongs to another tool/);

    for (const bad of ["Crm", "../x", "a".repeat(41), "crm-", "-crm"]) await assert.rejects(rt.deploy({ toolId: bad, image: IMAGES[0] }), /lowercase slug/, bad);
    assert.equal(await rt.status("never-deployed"), null);
    await rt.destroy("never-deployed");
    await assert.rejects(rt.promote("never-deployed", "x"), NotFoundError);
  });
});

// Real Azure: set KURIKO_AZURE_TEST_RUNTIME to the JSON the README's fixtures print. Tools have no public
// address, so this runs inside Kuriko's network (a Container Apps Job in the gateway's subnet), as
// the gateway would, with a managed identity standing in for the gateway's. Skipped otherwise.
const realRuntime = process.env.KURIKO_AZURE_TEST_RUNTIME;
if (realRuntime) {
  describe("azure runtime (real)", async () => {
    const { AzureBuilder } = await import("./builder.ts");
    const { tokenSource } = await import("./token.ts");
    const { buildFrom, sourceArchive } = await import("@kuriko/adapter-core");
    const c = JSON.parse(realRuntime) as {
      subscription: string; resourceGroup: string; location: string; environment: string; gatewaySubnet: string;
      registryName: string; doormanImage: string; pullUser: string; pullPassword: string; vault: string; invokeKey: string;
      storageAccount: string; sourcesContainer: string;
    };
    const token = tokenSource(process.env);
    const registry = `${c.registryName}.azurecr.io`;
    const builder = new AzureBuilder({ subscription: c.subscription, resourceGroup: c.resourceGroup, registry: c.registryName, storageAccount: c.storageAccount, sourcesContainer: c.sourcesContainer, token });
    const rt = new AzureRuntime(containerAppsApi({ subscription: c.subscription, resourceGroup: c.resourceGroup, token }), new InvokeSigner(createVaultCall(token, [c.vault]), c.vault, c.invokeKey), {
      location: c.location, environment: c.environment, gatewaySubnet: c.gatewaySubnet, registry,
      pullCredential: async () => ({ username: c.pullUser, password: c.pullPassword }), doormanImage: c.doormanImage, previewsKept: 2,
    });
    const serving = (version: string) => `import { createServer } from "node:http";\ncreateServer((req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: ${JSON.stringify(version)}, tool: true }))).listen(Number(process.env.PORT));\n`;
    // A tool that, asked, calls the addresses it's given and says what answered.
    const caller = `import { createServer } from "node:http";\ncreateServer(async (req, res) => {\n  const urls = JSON.parse(new URL(req.url, "http://x").searchParams.get("urls") ?? "[]");\n  const out = {};\n  for (const u of urls) { try { const r = await fetch(u, { redirect: "manual", signal: AbortSignal.timeout(8000) }); out[u] = r.status + " " + (await r.text()).slice(0, 80); } catch (e) { out[u] = "error " + (e.cause?.code ?? e.message); } }\n  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ calls: out }));\n}).listen(Number(process.env.PORT));\n`;
    const dockerfile = `FROM node:24-slim\nCOPY server.mjs /\nCMD ["node", "/server.mjs"]\n`;
    const build = async (toolId: string, server: string) => {
      const b = await buildFrom(builder, toolId, sourceArchive({ Dockerfile: dockerfile, "server.mjs": server }));
      assert.equal(b.state, "succeeded", b.log);
      return b.image!;
    };
    const used: string[] = [];
    const fresh = () => {
      const t = `contract-${randomBytes(4).toString("hex")}`;
      used.push(t);
      return t;
    };
    const images = [await build("contract-images", serving("a")), await build("contract-images", serving("b"))] as [string, string];

    after(async () => {
      for (const t of [...used, "contract-images"]) {
        await rt.destroy(t).catch(() => {});
        await builder.forget(t).catch(() => {});
      }
    });

    test("deploy creates a revision without moving traffic", () => runtimeChecks.deployKeepsTraffic(rt, fresh(), images));
    test("promote moves traffic and rollback restores the previous live revision", () => runtimeChecks.promoteAndRollback(rt, fresh(), images));
    test("rollback with nothing to roll back to fails", () => runtimeChecks.rollbackNeedsAnEarlierRevision(rt, fresh(), images));
    test("promoting an unknown revision fails", () => runtimeChecks.promotingUnknownFails(rt, fresh(), images));
    test("only the newest previews keep their address", () => runtimeChecks.oldPreviewsRetire(rt, fresh(), images, 2));
    test("destroy removes the tool", () => runtimeChecks.destroyRemoves(rt, fresh(), images));
    test("a built tool answers at its preview, its address serves what's live, and only Kuriko reaches either", () => runtimeChecks.servesOnlyKuriko(rt, builder, fresh()));
    test("a running tool gets no cloud identity and can't reach the internet", () => runtimeChecks.runningToolIsShutIn(rt, builder, fresh(), { internet: true }));

    test("one tool can't call another, by any route, even inside the same environment", async () => {
      const a = fresh();
      const b = fresh();
      const ra = await rt.deploy({ toolId: a, image: images[0] });
      const live = (await rt.promote(a, ra.id)).url;
      const host = new URL(live).hostname;
      const app = host.split(".")[0]!;
      const domain = host.slice(app.length + 1);
      // Kuriko reaches it.
      const ok = await fetch(live, { headers: await rt.invokeHeaders(live) });
      assert.equal(ok.status, 200);

      const rb = await rt.deploy({ toolId: b, image: await build(b, caller) });
      const routes = [live, `http://${host}/`, ra.previewUrl, `http://${app}/`, `https://${app}/`, `http://${app}.internal.${domain}/`, `https://${app}.internal.${domain}/`];
      let calls: Record<string, string> = {};
      for (const deadline = Date.now() + 300_000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 5000))) {
        const u = `${rb.previewUrl}/?urls=${encodeURIComponent(JSON.stringify(routes))}`;
        const res = await fetch(u, { headers: await rt.invokeHeaders(u), signal: AbortSignal.timeout(90_000) }).catch(() => null);
        if (res?.ok) {
          const j = (await res.json()) as { calls?: Record<string, string> };
          if (j.calls) {
            calls = j.calls;
            break;
          }
        }
      }
      console.log("tool B calling tool A:", JSON.stringify(calls, null, 2));
      assert.equal(Object.keys(calls).length, routes.length, "tool B answered");
      for (const [route, got] of Object.entries(calls)) assert.ok(!got.includes('"tool":true'), `tool B reached tool A at ${route}: ${got}`);
    });
  });
}
