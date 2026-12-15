import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canonicalQuery, canonicalUri, presign, sha256Hex, sign } from "./sigv4.ts";

interface Vector {
  name: string;
  method: string;
  path: string;
  query: string;
  headers: [string, string][];
  body: string;
  credentials: { access_key_id: string; secret_access_key: string; token?: string };
  region: string;
  service: string;
  timestamp: string;
  signBody: boolean;
  canonicalRequest: string;
  authorization: string;
  queryCanonicalRequest: string;
  querySignature: string;
  expiresIn: number;
}

/** AWS's own SigV4 test suite (aws-c-auth, Apache-2.0): see the file's "source" for the exact commit. */
const { vectors } = JSON.parse(readFileSync(new URL("./sigv4-vectors.json", import.meta.url), "utf8")) as { vectors: Vector[] };

describe("sigv4 against AWS's test suite", () => {
  test("has the cases", () => assert.equal(vectors.length, 30));

  for (const v of vectors) {
    test(v.name, () => {
      const host = v.headers.find(([k]) => k.toLowerCase() === "host")![1];
      const headers = v.headers.filter(([k]) => k.toLowerCase() !== "host");
      const { headers: added, canonicalRequest } = sign(
        { method: v.method, host, path: v.path, query: v.query, headers, ...(v.signBody ? { payloadHash: sha256Hex(v.body) } : {}) },
        { accessKeyId: v.credentials.access_key_id, secretAccessKey: v.credentials.secret_access_key, ...(v.credentials.token ? { sessionToken: v.credentials.token } : {}) },
        { region: v.region, service: v.service, now: new Date(v.timestamp), contentSha256Header: v.signBody },
      );
      assert.equal(canonicalRequest, v.canonicalRequest);
      assert.equal(added.authorization, v.authorization);
    });
  }
});

describe("presigned urls against AWS's test suite", () => {
  for (const v of vectors) {
    test(v.name, () => {
      const host = v.headers.find(([k]) => k.toLowerCase() === "host")![1];
      const headers = v.headers.filter(([k]) => k.toLowerCase() !== "host");
      const { query, canonicalRequest } = presign(
        { method: v.method, host, path: v.path, query: v.query, headers, ...(v.signBody ? { payloadHash: sha256Hex(v.body) } : {}) },
        { accessKeyId: v.credentials.access_key_id, secretAccessKey: v.credentials.secret_access_key, ...(v.credentials.token ? { sessionToken: v.credentials.token } : {}) },
        { region: v.region, service: v.service, now: new Date(v.timestamp), expiresIn: v.expiresIn },
      );
      assert.equal(canonicalRequest, v.queryCanonicalRequest);
      assert.equal(query.slice(query.lastIndexOf("X-Amz-Signature=") + 16), v.querySignature);
    });
  }
});

describe("sigv4 canonical forms", () => {
  test("a path is normalized and each segment encoded once", () => {
    assert.equal(canonicalUri(""), "/");
    assert.equal(canonicalUri("/a/b/../c/./d/"), "/a/c/d/");
    // Already encoded on the wire: encoded again, as every AWS service but S3 expects.
    assert.equal(canonicalUri("/t/crm/a%20b"), "/t/crm/a%2520b");
  });

  test("a query is decoded, encoded once and sorted; a plus stays a plus", () => {
    assert.equal(canonicalQuery("b=2&a=x%20y&a=1&c"), "a=1&a=x%20y&b=2&c=");
    assert.equal(canonicalQuery("q=a+b"), "q=a%2Bb");
  });
});
