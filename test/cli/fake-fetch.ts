// The CLI's own HTTP calls (Google's APIs, Kuriko's registry and provisioner) answered from the
// test's scenario instead of the network: nothing a test runs can reach a real service. A request no
// rule answers throws, as a network failure would, and is written down for the test to see.
import { answer } from "./scenario.ts";

globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input, init);
  const body = req.body ? await req.text() : "";
  const r = answer({ cmd: "fetch", args: [req.method, req.url], stdin: body, cwd: process.cwd() });
  if (!r) throw new TypeError(`fake-fetch: no answer for: ${req.method} ${req.url}`);
  // A HEAD (or 204/304) response has no body.
  const status = r.status ?? 200;
  const bodyless = req.method === "HEAD" || status === 204 || status === 304;
  return new Response(bodyless ? null : (r.stdout ?? ""), { status, headers: { "content-type": "application/json" } });
};
