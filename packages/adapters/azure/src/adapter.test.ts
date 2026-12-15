import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { AzureAddresses, createAzureAdapter, fromEnv, pullCredentialFrom } from "./index.ts";
import { AzureSecrets } from "./secrets.ts";
import type { VaultCall } from "./vault.ts";

const GATEWAY = "https://kuriko-gateway.happyhill-1a2b3c4d.uksouth.azurecontainerapps.io";
const VAULT = "https://acme-kuriko.vault.azure.net";

/** Every setting the install's Terraform gives the gateway on Azure. */
const SETTINGS = {
  KURIKO_AZURE_SUBSCRIPTION: "00000000-0000-0000-0000-000000000000",
  KURIKO_AZURE_RESOURCE_GROUP: "kuriko",
  KURIKO_AZURE_LOCATION: "uksouth",
  KURIKO_AZURE_TOOLS_ENVIRONMENT: "kuriko-tools",
  KURIKO_AZURE_GATEWAY_SUBNET: "10.40.0.0/27",
  KURIKO_AZURE_REGISTRY: "acmekurikotools",
  KURIKO_AZURE_STORAGE_ACCOUNT: "acmekurikosources",
  KURIKO_AZURE_SOURCES_CONTAINER: "sources",
  KURIKO_AZURE_KEY_VAULT: VAULT,
  KURIKO_AZURE_USER_TOKENS_KEY: "kuriko-user-tokens",
  KURIKO_AZURE_INVOKE_KEY: "kuriko-tool-invoke",
  KURIKO_AZURE_PULL_SECRET: "kuriko-registry-pull",
  KURIKO_AZURE_DOORMAN_IMAGE: "acmekurikotools.azurecr.io/kuriko/doorman@sha256:" + "0".repeat(64),
  KURIKO_TOOL_ADDRESS_TAGS: "t-1a2b3c4d,t-5e6f7a8b",
};

describe("azure tool addresses (offline)", () => {
  test("a tool's address is a label on the gateway's own app, from the pool Terraform made", () => {
    const a = new AzureAddresses(["t-1a2b3c4d", "t-5e6f7a8b"]);
    assert.equal(a.origin(GATEWAY, "t-1a2b3c4d"), "https://kuriko-gateway---t-1a2b3c4d.happyhill-1a2b3c4d.uksouth.azurecontainerapps.io");
    assert.equal(a.free(new Set()), "t-1a2b3c4d");
    assert.equal(a.free(new Set(["t-1a2b3c4d"])), "t-5e6f7a8b");
    assert.equal(a.free(new Set(["t-1a2b3c4d", "t-5e6f7a8b"])), null, "none left: the gateway says so instead of making one");
    assert.throws(() => new AzureAddresses(["t-1a2b3c4d", "evil"]), /Not tool address tags: evil/);
    for (const tag of ["../evil", "r-1a2b3c4d", "t-1A2B3C4D", "t-1a2b3c4d.x"]) assert.throws(() => a.origin(GATEWAY, tag), /Not a tool address tag/, tag);
  });

  test("only a Container Apps address can have tools' addresses under it", () => {
    const a = new AzureAddresses(["t-1a2b3c4d"]);
    for (const url of [
      "http://kuriko-gateway.happyhill-1a2b3c4d.uksouth.azurecontainerapps.io", // not https
      "https://kuriko.acme.com", // a custom domain: labels only exist under the environment's own domain
      "https://kuriko-gateway.azurecontainerapps.io",
      "https://kuriko--gateway.happyhill-1a2b3c4d.uksouth.azurecontainerapps.io", // "--" marks a revision
      "https://kuriko-gateway---t-00000000.happyhill-1a2b3c4d.uksouth.azurecontainerapps.io", // already a label
      "https://kuriko-gateway.happyhill-1a2b3c4d.uksouth.azurecontainerapps.io.evil.com",
      "https://kuriko-gateway.happyhill-1a2b3c4d.uksouth.azurecontainerapps.io:8443",
    ])
      assert.throws(() => a.origin(url, "t-1a2b3c4d"), /isn't a Container Apps address/, url);
  });

  test("the gateway tells a tool's address by its label, and nothing else is one", () => {
    const a = new AzureAddresses(["t-1a2b3c4d"]);
    assert.equal(a.isToolHost(new URL(a.origin(GATEWAY, "t-1a2b3c4d")).host), true);
    assert.equal(a.isToolHost("KURIKO-GATEWAY---T-1A2B3C4D.happyhill-1a2b3c4d.uksouth.azurecontainerapps.io"), true, "any case");
    for (const host of [
      "",
      new URL(GATEWAY).host, // the gateway's own address
      "tool-hello---r-1a2b3c4d.inner-9f8e7d6c.uksouth.azurecontainerapps.io", // a tool's preview, in the tools' environment
      "kuriko-gateway---t-1a2b3c4.happyhill-1a2b3c4d.uksouth.azurecontainerapps.io",
      "t-1a2b3c4d---kuriko-gateway-123.europe-west2.run.app", // Cloud Run's shape
      "t-1a2b3c4d.localhost:3939", // local's shape
    ])
      assert.equal(a.isToolHost(host), false, host);
  });
});

describe("azure adapter (offline)", () => {
  test("the gateway's settings make the whole adapter; a missing one is named", () => {
    const adapter = fromEnv({ ...SETTINGS, IDENTITY_ENDPOINT: "http://localhost:42356/msi/token", IDENTITY_HEADER: "x" });
    assert.equal(adapter.name, "azure");
    for (const part of ["runtime", "builder", "secrets", "keys", "addresses"] as const) assert.ok(adapter[part], part);
    assert.equal(adapter.bigquery, undefined, "BigQuery's identity is Google Cloud's alone");
    assert.equal(adapter.addresses.free(new Set()), "t-1a2b3c4d", "the pool comes from KURIKO_TOOL_ADDRESS_TAGS");
    assert.equal(adapter.secrets.ref("kuriko-auth-secret").id, `${VAULT}/secrets/kuriko-auth-secret`);
    for (const name of Object.keys(SETTINGS)) {
      const { [name as keyof typeof SETTINGS]: _, ...without } = SETTINGS;
      assert.throws(() => fromEnv(without), new RegExp(`Missing required env var ${name}`), name);
    }
  });

  test("data sources' vaults are optional, and only those named can be read", async () => {
    const adapter = createAzureAdapter({
      subscription: SETTINGS.KURIKO_AZURE_SUBSCRIPTION, resourceGroup: "kuriko", location: "uksouth", toolsEnvironment: "kuriko-tools",
      gatewaySubnet: "10.40.0.0/27", registry: "acmekurikotools", storageAccount: "acmekurikosources", sourcesContainer: "sources",
      vault: VAULT, key: "kuriko-user-tokens", invokeKey: "kuriko-tool-invoke", pullSecret: "kuriko-registry-pull",
      doormanImage: SETTINGS.KURIKO_AZURE_DOORMAN_IMAGE, dataSourceVaults: ["https://acme-data.vault.azure.net"],
      token: async () => "t",
      fetch: (async (url: string | URL) => Response.json({ value: `read ${new URL(url).pathname}` })) as typeof fetch,
    });
    assert.equal(await adapter.secrets.read({ id: "https://acme-data.vault.azure.net/secrets/snowflake-key" }), "read /secrets/snowflake-key");
    await assert.rejects(adapter.secrets.read({ id: "https://elsewhere.vault.azure.net/secrets/x" }), /isn't in a Key Vault this install was set up to read/);
  });

  test("the registry's pull token comes from Kuriko's vault, and a malformed one says what it should be", async () => {
    const stored: Record<string, string> = {};
    const call: VaultCall = (async (_method: string, url: string) => ({ value: stored[new URL(url).pathname] ?? "" })) as VaultCall;
    const secrets = new AzureSecrets(call, VAULT, [VAULT]);
    stored["/secrets/kuriko-registry-pull"] = JSON.stringify({ username: "kuriko-pull", password: "p4ss" });
    assert.deepEqual(await pullCredentialFrom(secrets, "kuriko-registry-pull"), { username: "kuriko-pull", password: "p4ss" });
    for (const bad of ["", "kuriko-pull:p4ss", "{}", JSON.stringify({ username: "kuriko-pull" }), JSON.stringify({ username: "", password: "p" }), JSON.stringify({ username: 1, password: "p" })]) {
      stored["/secrets/kuriko-registry-pull"] = bad;
      await assert.rejects(pullCredentialFrom(secrets, "kuriko-registry-pull"), (e: Error) => {
        assert.match(e.message, /must be JSON \{"username": \.\.\., "password": \.\.\.\}/);
        assert.ok(!e.message.includes("p4ss"), "the error never repeats what was stored");
        return true;
      }, bad);
    }
  });
});

// Real Azure: set KURIKO_AZURE_TEST_ADAPTER to the JSON the README's fixtures print. Tools have no public
// address, so this runs inside Kuriko's network (a Container Apps Job in the gateway's subnet), as the
// gateway would, with a managed identity standing in for the gateway's. Skipped otherwise.
const real = process.env.KURIKO_AZURE_TEST_ADAPTER;
if (real) {
  const { after } = await import("node:test");
  const { randomBytes } = await import("node:crypto");
  const { buildFrom, runAdapterContract, sourceArchive } = await import("@kuriko/adapter-core");
  const c = JSON.parse(real) as {
    subscription: string; resourceGroup: string; location: string; toolsEnvironment: string; gatewaySubnet: string;
    registry: string; storageAccount: string; sourcesContainer: string; vault: string; userTokensKey: string;
    invokeKey: string; pullSecret: string; doormanImage: string; contractSecret: { name: string; value: string };
  };
  const adapter = createAzureAdapter({
    subscription: c.subscription, resourceGroup: c.resourceGroup, location: c.location, toolsEnvironment: c.toolsEnvironment,
    gatewaySubnet: c.gatewaySubnet, registry: c.registry, storageAccount: c.storageAccount, sourcesContainer: c.sourcesContainer,
    vault: c.vault, key: c.userTokensKey, invokeKey: c.invokeKey, pullSecret: c.pullSecret, doormanImage: c.doormanImage,
    toolAddressTags: ["t-0000000a", "t-0000000b"],
    previewsKept: 2, // each deploy is a real Container Apps change: keep the run short
  });
  const serving = (version: string) => `import { createServer } from "node:http";\ncreateServer((req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: ${JSON.stringify(version)}, tool: true }))).listen(Number(process.env.PORT));\n`;
  const dockerfile = `FROM node:24-slim\nCOPY server.mjs /\nCMD ["node", "/server.mjs"]\n`;
  const build = async (toolId: string, server: string) => {
    const b = await buildFrom(adapter.builder, toolId, sourceArchive({ Dockerfile: dockerfile, "server.mjs": server }));
    assert.equal(b.state, "succeeded", b.log);
    return b.image!;
  };
  // Two images every check can run, built once.
  let images: Promise<[string, string]> | undefined;
  const imagesOnce = () => (images ??= (async () => [await build("contract-images", serving("a")), await build("contract-images", serving("b"))] as [string, string])());
  after(() => adapter.builder.forget("contract-images").catch(() => {}));

  runAdapterContract("azure", async () => ({
    adapter,
    previewsKept: 2,
    gatewayUrl: `https://kuriko-gateway.happyhill-1a2b3c4d.${c.location}.azurecontainerapps.io`,
    secret: { ref: adapter.secrets.ref(c.contractSecret.name), value: c.contractSecret.value },
    images: await imagesOnce(),
  }));

  describe("azure runtime (real)", () => {
    const used: string[] = [];
    const fresh = () => {
      const t = `contract-${randomBytes(4).toString("hex")}`;
      used.push(t);
      return t;
    };
    after(async () => {
      for (const t of used) {
        await adapter.runtime.destroy(t).catch(() => {});
        await adapter.builder.forget(t).catch(() => {});
      }
    });
    // A tool that, asked, calls the addresses it's given and says what answered.
    const caller = `import { createServer } from "node:http";\ncreateServer(async (req, res) => {\n  const urls = JSON.parse(new URL(req.url, "http://x").searchParams.get("urls") ?? "[]");\n  const out = {};\n  for (const u of urls) { try { const r = await fetch(u, { redirect: "manual", signal: AbortSignal.timeout(8000) }); out[u] = r.status + " " + (await r.text()).slice(0, 80); } catch (e) { out[u] = "error " + (e.cause?.code ?? e.message); } }\n  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ calls: out }));\n}).listen(Number(process.env.PORT));\n`;

    test("one tool can't call another, by any route, even inside the same environment", async () => {
      const rt = adapter.runtime;
      const [a, b] = [fresh(), fresh()];
      const ra = await rt.deploy({ toolId: a, image: (await imagesOnce())[0] });
      const live = (await rt.promote(a, ra.id)).url;
      const host = new URL(live).hostname;
      const app = host.split(".")[0]!;
      const domain = host.slice(app.length + 1);
      // Kuriko reaches it.
      const ok = await fetch(live, { headers: await rt.invokeHeaders({ method: "GET", url: live }) });
      assert.equal(ok.status, 200);

      const rb = await rt.deploy({ toolId: b, image: await build(b, caller) });
      const routes = [live, `http://${host}/`, ra.previewUrl, `http://${app}/`, `https://${app}/`, `http://${app}.internal.${domain}/`, `https://${app}.internal.${domain}/`];
      let calls: Record<string, string> = {};
      for (const deadline = Date.now() + 300_000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 5000))) {
        const u = `${rb.previewUrl}/?urls=${encodeURIComponent(JSON.stringify(routes))}`;
        const res = await fetch(u, { headers: await rt.invokeHeaders({ method: "GET", url: u }), signal: AbortSignal.timeout(90_000) }).catch(() => null);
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
