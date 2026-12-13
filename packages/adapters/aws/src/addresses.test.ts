import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { AwsAddresses, siteOf } from "./addresses.ts";

const GATEWAY = "https://kuriko.acme.com";

describe("AWS tool addresses", () => {
  test("a tool's address is its tag under the tools domain", () => {
    const a = new AwsAddresses("acme-tools.com", GATEWAY);
    assert.equal(a.origin(GATEWAY, "t-0a1b2c3d"), "https://t-0a1b2c3d.acme-tools.com");
    assert.equal(new AwsAddresses("Kuriko.Acme-Tools.com.", GATEWAY).origin(GATEWAY, "t-0a1b2c3d"), "https://t-0a1b2c3d.kuriko.acme-tools.com", "lowercase, no trailing dot");
    for (const bad of ["t-0A1B2C3D", "t-123", "x-0a1b2c3d", "t-0a1b2c3d.evil", ""]) assert.throws(() => a.origin(GATEWAY, bad), /Not a tool address tag/, bad);
  });

  test("there's no pool: any tag not taken is free, and a taken one is never given out", () => {
    const a = new AwsAddresses("acme-tools.com", GATEWAY);
    const taken = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const t = a.free(taken)!;
      assert.match(t, /^t-[0-9a-f]{8}$/);
      assert.ok(!taken.has(t));
      taken.add(t);
    }
  });

  test("only a tag directly under the tools domain is a tool's host", () => {
    const a = new AwsAddresses("acme-tools.com", GATEWAY);
    for (const yes of ["t-0a1b2c3d.acme-tools.com", "T-0A1B2C3D.ACME-TOOLS.COM", "t-0a1b2c3d.acme-tools.com:443"]) assert.ok(a.isToolHost(yes), yes);
    for (const no of [
      "acme-tools.com",
      "kuriko.acme.com",
      "t-0a1b2c3d.acme.com",
      "x.t-0a1b2c3d.acme-tools.com",
      "t-0a1b2c3d.acme-tools.com.evil.example",
      "t-0a1b2c3d.evilacme-tools.com",
      "t-0a1b2c3d.acme-tools.com:8443",
      "t-0a1b2c3dd.acme-tools.com",
      "",
    ])
      assert.ok(!a.isToolHost(no), no);
  });

  test("the tools domain must be a site of its own: not the gateway's, nor a public suffix", () => {
    const sameSite = [
      ["tools.acme.com", "https://kuriko.acme.com"],
      ["acme.com", "https://kuriko.acme.com"],
      ["acme-tools.com", "https://kuriko.acme-tools.com"],
      ["tools.acme.co.uk", "https://kuriko.acme.co.uk"],
    ];
    for (const [tools, gw] of sameSite) assert.throws(() => new AwsAddresses(tools!, gw!), /same site/, `${tools} with ${gw}`);
    for (const suffix of ["com", "co.uk", "github.io"]) assert.throws(() => new AwsAddresses(suffix, GATEWAY), /public suffix|Not a domain/, suffix);
    for (const [tools, gw] of [
      ["acme-tools.com", "https://kuriko.acme.com"],
      ["tools.acme-tools.com", "https://kuriko.acme.com"],
      ["acme-tools.co.uk", "https://kuriko.acme.co.uk"], // both under co.uk, which browsers keep apart
      ["acme-tools.dev", "https://kuriko.acme.com"],
    ])
      assert.doesNotThrow(() => new AwsAddresses(tools!, gw!), `${tools} with ${gw}`);
    assert.throws(() => new AwsAddresses("acme tools.com", GATEWAY), /Not a domain/);
    assert.throws(() => new AwsAddresses("acme-tools.com", "http://kuriko.acme.com"), /https/);
  });

  test("the message says what to use instead", () => {
    assert.throws(() => new AwsAddresses("tools.acme.com", GATEWAY), /set cookies for all of acme\.com.*such as acme-tools\.com/);
  });

  test("sites are what browsers use: the Public Suffix List, private suffixes included", () => {
    assert.equal(siteOf("kuriko.acme.com"), "acme.com");
    assert.equal(siteOf("kuriko.acme.co.uk"), "acme.co.uk");
    assert.equal(siteOf("someone.github.io"), "someone.github.io");
    assert.equal(siteOf("co.uk"), null);
  });
});
