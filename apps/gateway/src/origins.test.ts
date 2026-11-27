import { test } from "node:test";
import assert from "node:assert/strict";
import { isToolHost, requestOrigin } from "./origins.ts";

test("a request's origin is the gateway's scheme and the host it names, or nothing if the host isn't one", () => {
  assert.equal(requestOrigin("https://gw.acme.com", "T-0a1b2c3d.Acme.com:8443"), "https://t-0a1b2c3d.acme.com:8443");
  assert.equal(requestOrigin("http://localhost:3939", "localhost:3939"), "http://localhost:3939");
  for (const host of [undefined, "", "evil.com/x", "evil.com@gw.acme.com", "a b", "gw.acme.com:port", "gw.acme.com\r\nx: y", "[::1]"])
    assert.equal(requestOrigin("https://gw.acme.com", host), null, String(host));
});

test("a tool's own address is a tag the adapters make, at the start of the host", () => {
  assert.equal(isToolHost("t-0a1b2c3d---kuriko-gateway-abc.a.run.app"), true, "Cloud Run");
  assert.equal(isToolHost("t-0A1B2C3D.localhost:3939"), true, "locally, any case");
  for (const host of [undefined, "", "kuriko-gateway-abc.a.run.app", "t-0a1b2c3.localhost", "t-0a1b2c3g.localhost", "x.t-0a1b2c3d.localhost", "t-0a1b2c3d-x.localhost"])
    assert.equal(isToolHost(host), false, String(host));
});
