import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { NotFoundError, checkKeys, checkSecrets } from "@kuriko/adapter-core";
import { AwsApiError, containerUrl, createSecretsAndKeys, credentialSource, type AwsCredentials } from "./index.ts";

const REGION = "eu-west-2";
const ACCOUNT = "111122223333";
const KEY = `arn:aws:kms:${REGION}:${ACCOUNT}:key/1234abcd-12ab-34cd-56ef-1234567890ab`;
const OTHER_KEY = `arn:aws:kms:${REGION}:${ACCOUNT}:key/0000abcd-12ab-34cd-56ef-1234567890ab`;
const DATA_ARN = "arn:aws:secretsmanager:us-east-1:444455556666:secret:data/snowflake-key-AbCdEf";
const CREDS: AwsCredentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "not-a-real-secret", sessionToken: "session-token" };

interface Call {
  host: string;
  target: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

/**
 * KMS and Secrets Manager as AWS documents their JSON APIs. KMS's encrypted data keys are opaque
 * handles here; Decrypt refuses one for another key or another encryption context, as KMS does.
 */
function fakeAws() {
  const calls: Call[] = [];
  const dataKeys = new Map<string, { key: Buffer; keyId: string; context: string }>();
  const secrets: Record<string, Record<string, { value?: string; binary?: string; stages: string[] }>> = {
    "kuriko-auth-secret": { "11111111-1111-1111-1111-111111111111": { value: "old", stages: ["AWSPREVIOUS"] }, "22222222-2222-2222-2222-222222222222": { value: "s3cr3t", stages: ["AWSCURRENT"] } },
    [DATA_ARN]: { "33333333-3333-3333-3333-333333333333": { value: "-----BEGIN PRIVATE KEY-----", stages: ["AWSCURRENT"] } },
    "binary-thing": { "44444444-4444-4444-4444-444444444444": { binary: "AAEC", stages: ["AWSCURRENT"] } },
  };
  const error = (status: number, type: string, message = `${type} (fake)`) => Response.json({ __type: `com.amazonaws.fake#${type}`, message }, { status });

  const fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const u = new URL(input);
    const headers = init.headers as Record<string, string>;
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ host: u.host, target: headers["x-amz-target"]!, body, headers });
    assert.equal(u.protocol, "https:");
    assert.equal(u.pathname, "/");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(headers["content-type"], "application/x-amz-json-1.1");
    const service = u.host.split(".")[0]!;
    const region = u.host.split(".")[1]!;
    assert.match(headers.authorization!, new RegExp(`^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/\\d{8}/${region}/${service}/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target, Signature=[0-9a-f]{64}$`));
    assert.equal(headers["x-amz-security-token"], "session-token");

    if (headers["x-amz-target"] === "secretsmanager.GetSecretValue") {
      const id = String(body.SecretId);
      if (id.includes("not-granted")) return error(400, "AccessDeniedException", "User is not authorized to perform: secretsmanager:GetSecretValue");
      const versions = secrets[id];
      if (!versions) return error(400, "ResourceNotFoundException", "Secrets Manager can't find the specified secret.");
      const [, v] =
        Object.entries(versions).find(([vid, x]) => (body.VersionId ? vid === body.VersionId : x.stages.includes(String(body.VersionStage ?? "AWSCURRENT")))) ?? [];
      if (!v) return error(400, "ResourceNotFoundException", "Secrets Manager can't find the specified secret value for staging label");
      return Response.json(v.value !== undefined ? { SecretString: v.value } : { SecretBinary: v.binary });
    }
    if (headers["x-amz-target"] === "TrentService.GenerateDataKey") {
      assert.equal(body.KeySpec, "AES_256");
      if (body.KeyId !== KEY && body.KeyId !== OTHER_KEY) return error(400, "NotFoundException");
      const key = randomBytes(32);
      const handle = randomBytes(150);
      dataKeys.set(handle.toString("base64"), { key, keyId: String(body.KeyId), context: JSON.stringify(body.EncryptionContext) });
      return Response.json({ KeyId: body.KeyId, Plaintext: key.toString("base64"), CiphertextBlob: handle.toString("base64") });
    }
    if (headers["x-amz-target"] === "TrentService.Decrypt") {
      const d = dataKeys.get(String(body.CiphertextBlob));
      if (!d) return error(400, "InvalidCiphertextException");
      if (body.KeyId !== d.keyId) return error(400, "IncorrectKeyException");
      if (JSON.stringify(body.EncryptionContext) !== d.context) return error(400, "InvalidCiphertextException");
      return Response.json({ KeyId: d.keyId, Plaintext: d.key.toString("base64") });
    }
    return error(400, "UnknownOperationException");
  }) as typeof globalThis.fetch;
  return { fetch, calls, secrets };
}

function setup(o: { dataSourceSecrets?: string[]; kmsKey?: string } = {}) {
  const aws = fakeAws();
  const kit = createSecretsAndKeys({
    region: REGION,
    account: ACCOUNT,
    kmsKey: o.kmsKey ?? KEY,
    ...(o.dataSourceSecrets ? { dataSourceSecrets: o.dataSourceSecrets } : {}),
    credentials: async () => CREDS,
    fetch: aws.fetch,
  });
  return { ...kit, aws };
}

describe("aws secrets (offline)", () => {
  test("keep the contract's guarantee", async () => {
    const { secrets } = setup();
    await checkSecrets(secrets, { ref: secrets.ref("kuriko-auth-secret"), value: "s3cr3t" });
  });

  test("Kuriko's own are read by name, in the install's own region", async () => {
    const { secrets, aws } = setup();
    assert.deepEqual(secrets.ref("kuriko-auth-secret"), { id: "kuriko-auth-secret" });
    await secrets.read(secrets.ref("kuriko-auth-secret"));
    assert.equal(aws.calls[0]!.host, `secretsmanager.${REGION}.amazonaws.com`);
    assert.deepEqual(aws.calls[0]!.body, { SecretId: "kuriko-auth-secret" });
  });

  test("a version is an id or a staging label", async () => {
    const { secrets, aws } = setup();
    assert.equal(await secrets.read({ id: "kuriko-auth-secret", version: "11111111-1111-1111-1111-111111111111" }), "old");
    assert.equal(await secrets.read({ id: "kuriko-auth-secret", version: "AWSPREVIOUS" }), "old");
    assert.deepEqual(aws.calls.map((c) => c.body), [
      { SecretId: "kuriko-auth-secret", VersionId: "11111111-1111-1111-1111-111111111111" },
      { SecretId: "kuriko-auth-secret", VersionStage: "AWSPREVIOUS" },
    ]);
    await assert.rejects(secrets.read({ id: "kuriko-auth-secret", version: "../x" }), NotFoundError);
  });

  test("a data source's secret elsewhere is read only if the install lists it, from its own region", async () => {
    await assert.rejects(setup().secrets.read({ id: DATA_ARN }), /isn't in this install's account and region/);
    for (const listed of [DATA_ARN, "arn:aws:secretsmanager:us-east-1:444455556666:secret:data/*"]) {
      const { secrets, aws } = setup({ dataSourceSecrets: [listed] });
      assert.equal(await secrets.read({ id: DATA_ARN }), "-----BEGIN PRIVATE KEY-----");
      assert.equal(aws.calls[0]!.host, "secretsmanager.us-east-1.amazonaws.com");
    }
    // A prefix lists what's under it, and nothing beside it.
    const { secrets } = setup({ dataSourceSecrets: ["arn:aws:secretsmanager:us-east-1:444455556666:secret:data/*"] });
    await assert.rejects(secrets.read({ id: "arn:aws:secretsmanager:us-east-1:444455556666:secret:database-AbCdEf" }), /isn't in this install's account/);
  });

  test("a secret by ARN in the install's own account and region needs no listing", async () => {
    const { secrets, aws } = setup();
    await assert.rejects(secrets.read({ id: `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:nope-AbCdEf` }), NotFoundError);
    assert.equal(aws.calls.length, 1);
  });

  test("refs that aren't a name or an allowed ARN are refused before AWS is called", async () => {
    const { secrets, aws } = setup({ dataSourceSecrets: [DATA_ARN] });
    for (const id of [
      "",
      "arn:aws:secretsmanager:eu-west-2:999999999999:secret:kuriko-auth-secret",
      `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:kuriko-auth-secret`,
      `arn:aws:kms:${REGION}:${ACCOUNT}:key/x`,
      "arn:anything",
      "name with spaces",
      "https://evil.example/",
      `${DATA_ARN}x`,
    ])
      await assert.rejects(secrets.read({ id }), NotFoundError, id);
    assert.equal(aws.calls.length, 0);
  });

  test("listed ARNs must be ARNs", () => {
    for (const bad of ["*", "arn:aws:*", "arn:aws:secretsmanager:us-east-1:444455556666:*", "data/*"])
      assert.throws(() => setup({ dataSourceSecrets: [bad] }), /Not a Secrets Manager ARN/, bad);
  });

  test("an ungranted secret reads as not found; other errors pass through", async () => {
    const { secrets } = setup();
    await assert.rejects(secrets.read({ id: "not-granted" }), (e: Error) => e instanceof NotFoundError && /isn't allowed to read it/.test(e.message));
    await assert.rejects(secrets.read({ id: "binary-thing" }), /binary data/);
  });
});

describe("aws keys (offline)", () => {
  test("keep the contract's guarantee", async () => {
    await checkKeys(setup().keys);
  });

  test("the context goes to KMS as the data key's encryption context, and the configured key is always named", async () => {
    const { keys, aws } = setup();
    const sealed = await keys.encrypt(new TextEncoder().encode("refresh-token"), "user:a@co/hubspot");
    await keys.decrypt(sealed, "user:a@co/hubspot");
    assert.deepEqual(
      aws.calls.map((c) => [c.target, c.body.KeyId, c.body.EncryptionContext]),
      [
        ["TrentService.GenerateDataKey", KEY, { kuriko: "user:a@co/hubspot" }],
        ["TrentService.Decrypt", KEY, { kuriko: "user:a@co/hubspot" }],
      ],
    );
    assert.equal(aws.calls[0]!.host, `kms.${REGION}.amazonaws.com`);
  });

  test("a token set bigger than KMS's own 4 KB limit round-trips", async () => {
    const { keys } = setup();
    const big = randomBytes(20_000);
    assert.deepEqual(Buffer.from(await keys.decrypt(await keys.encrypt(big, "user:a@co/salesforce"), "user:a@co/salesforce")), big);
  });

  test("a ciphertext from another key doesn't open", async () => {
    const aws = fakeAws();
    const make = (kmsKey: string) => createSecretsAndKeys({ region: REGION, account: ACCOUNT, kmsKey, credentials: async () => CREDS, fetch: aws.fetch }).keys;
    const sealed = await make(OTHER_KEY).encrypt(new TextEncoder().encode("x"), "c");
    await assert.rejects(make(KEY).decrypt(sealed, "c"), (e: Error) => e instanceof AwsApiError && e.type === "IncorrectKeyException");
  });

  test("any change to a ciphertext is refused", async () => {
    const { keys } = setup();
    const sealed = await keys.encrypt(new TextEncoder().encode("refresh-token-123"), "c");
    // Every byte of the body, IV and tag is checked by GCM; the header and data key by KMS or GCM.
    for (let i = 0; i < sealed.length; i++) {
      const bent = new Uint8Array(sealed);
      bent[i]! ^= 1;
      await assert.rejects(keys.decrypt(bent, "c"), Error, `byte ${i}`);
    }
    await assert.rejects(keys.decrypt(sealed.subarray(0, 20), "c"), /Not a ciphertext/);
    await assert.rejects(keys.decrypt(new Uint8Array(0), "c"), /Not a ciphertext/);
  });

  test("the key must be a KMS key or alias in the install's own account and region", () => {
    for (const bad of [
      "1234abcd-12ab-34cd-56ef-1234567890ab",
      "alias/kuriko",
      `arn:aws:kms:us-east-1:${ACCOUNT}:key/1234abcd-12ab-34cd-56ef-1234567890ab`,
      `arn:aws:kms:${REGION}:999999999999:key/1234abcd-12ab-34cd-56ef-1234567890ab`,
      `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:x`,
    ])
      assert.throws(() => setup({ kmsKey: bad }), Error, bad);
    setup({ kmsKey: `arn:aws:kms:${REGION}:${ACCOUNT}:alias/kuriko-user-tokens` });
  });
});

describe("aws credentials", () => {
  const ok = { AccessKeyId: "AKID", SecretAccessKey: "secret", Token: "tok", Expiration: new Date(Date.now() + 3600_000).toISOString() };

  test("come from the environment first, as Lambda gives them", async () => {
    const c = await credentialSource({ AWS_ACCESS_KEY_ID: "AKID", AWS_SECRET_ACCESS_KEY: "secret", AWS_SESSION_TOKEN: "tok" }, { aws: async () => assert.fail("not the CLI") })();
    assert.deepEqual(c, { accessKeyId: "AKID", secretAccessKey: "secret", sessionToken: "tok" });
  });

  test("then from ECS's container endpoint, with its token", async () => {
    const asked: [string, string | undefined][] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      asked.push([url, (init.headers as Record<string, string>).authorization]);
      assert.equal(init.redirect, "error");
      return Response.json(ok);
    }) as typeof globalThis.fetch;
    const c = await credentialSource({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc" }, { fetch })();
    assert.equal(c.sessionToken, "tok");
    const dir = mkdtempSync(join(tmpdir(), "kuriko-aws-"));
    try {
      writeFileSync(join(dir, "token"), "file-token\n");
      await credentialSource({ AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1/credentials", AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: join(dir, "token") }, { fetch })();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    assert.deepEqual(asked, [
      ["http://169.254.170.2/v2/credentials/abc", undefined],
      ["http://169.254.170.23/v1/credentials", "file-token"],
    ]);
  });

  test("a full container URI can't point anywhere else", () => {
    for (const bad of ["http://evil.example/creds", "http://169.254.169.254/latest", "ftp://127.0.0.1/"]) assert.throws(() => containerUrl({ AWS_CONTAINER_CREDENTIALS_FULL_URI: bad }), /must be https/, bad);
    assert.equal(containerUrl({ AWS_CONTAINER_CREDENTIALS_FULL_URI: "https://creds.example/x" }), "https://creds.example/x");
  });

  test("else from the signed-in AWS CLI, kept until near expiry", async () => {
    let runs = 0;
    let expiry = Date.now() + 3600_000;
    const aws = async (args: string[]) => {
      runs++;
      assert.deepEqual(args, ["configure", "export-credentials", "--format", "process"]);
      return JSON.stringify({ Version: 1, AccessKeyId: `AKID${runs}`, SecretAccessKey: "secret", SessionToken: "tok", Expiration: new Date(expiry).toISOString() });
    };
    const source = credentialSource({}, { aws });
    assert.equal((await source()).accessKeyId, "AKID1");
    assert.equal((await source()).accessKeyId, "AKID1", "cached");
    expiry = Date.now() + 60_000;
    const again = credentialSource({}, { aws });
    await again();
    assert.equal((await again()).accessKeyId, "AKID3", "credentials about to expire are fetched again");
  });

  test("no credentials anywhere says how to sign in, and never shows a secret", async () => {
    await assert.rejects(credentialSource({}, { aws: async () => Promise.reject(new Error("aws: not signed in")) })(), /aws sso login/);
    await assert.rejects(credentialSource({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/x" }, { fetch: (async () => Response.json({ SecretAccessKey: "leak-me" })) as typeof fetch })(), (e: Error) => !e.message.includes("leak-me"));
  });
});

// Real AWS: set KURIKO_AWS_TEST_KMS_KEY to a throwaway key's ARN (see README for the fixtures). Skipped
// otherwise. Credentials come from the signed-in AWS CLI (AWS_PROFILE).
const realKey = process.env.KURIKO_AWS_TEST_KMS_KEY;
if (realKey) {
  describe("aws secrets manager and kms (real)", () => {
    const [, , , region, account] = realKey.split(":") as [string, string, string, string, string];
    const kit = createSecretsAndKeys({ region, account, kmsKey: realKey });

    test("secrets keep the contract's guarantee", async () => {
      await checkSecrets(kit.secrets, { ref: kit.secrets.ref("kuriko-contract-secret"), value: "contract-secret-value" });
    });

    test("a missing secret named by ARN is not found", async () => {
      await assert.rejects(kit.secrets.read({ id: `arn:aws:secretsmanager:${region}:${account}:secret:kuriko-never-made-AbCdEf` }), NotFoundError);
    });

    test("keys keep the contract's guarantee", async () => {
      await checkKeys(kit.keys);
    });

    test("a token sealed before the key rotates still opens after", async () => {
      const plain = new TextEncoder().encode("refresh-token-123");
      const before = await kit.keys.encrypt(plain, "user:a@co/hubspot");
      execFileSync("aws", ["kms", "rotate-key-on-demand", "--key-id", realKey, "--region", region, "--output", "text"]);
      const after = await kit.keys.encrypt(plain, "user:a@co/hubspot");
      assert.deepEqual(await kit.keys.decrypt(before, "user:a@co/hubspot"), plain);
      assert.deepEqual(await kit.keys.decrypt(after, "user:a@co/hubspot"), plain);
    });
  });
}
