# @kuriko/doorman

A tool's front door, for clouds whose runtime can't itself refuse callers that aren't Kuriko. Cloud Run can (only the gateway's identity may invoke a tool), so GCP doesn't use it. Azure Container Apps can't without Entra built-in authentication, so the Azure runtime puts a doorman in every tool's app.

It's a second container next to the tool, and receives all the app's traffic:

- A request goes on to the tool (on localhost) only if it carries `x-kuriko-invoke`: a JWT the gateway signed (ES256, a P-256 key), naming this app (`aud: tool:<app>`), issued by `kuriko`, valid for at most 15 minutes. Anything else gets a 401 and never reaches the tool.
- The token is removed before the request goes on, so a tool never holds one it could use elsewhere.
- WebSockets and other upgrades are checked the same way.
- With no tool behind it, it's Kuriko's placeholder: "This tool hasn't been published yet", still only for Kuriko.

The gateway drops any `x-kuriko-*` header that comes from a browser, so only the gateway can send a token.

Settings (environment): `PORT` (where it listens), `KURIKO_DOORMAN_TOOL` (the app tokens must name), `KURIKO_DOORMAN_KEYS` (the gateway's public keys, JWKs by key id), `KURIKO_DOORMAN_UPSTREAM_PORT` (the tool's port; unset for the placeholder).

No dependencies. Its image is released with Kuriko's others (`doorman`).
