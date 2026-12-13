# @kuriko/gateway

MCP server and data gateway. The only Kuriko service allowed to read credentials.

```bash
npm run dev:up && npm run dev:seed     # from the repo root: Keycloak + Postgres, dev policy, .env files
npm run dev:gateway                    # http://localhost:3939/mcp; tools it deploys run in Docker, on :4000
```

## Request path

1. **Verify the token** (`auth.ts`). RS256 only, optionally a required `typ` (`at+jwt`), the signature checked against the issuer's published keys, then the exact issuer, the gateway's audience, expiry, and a verified email. Anything else gets a 401 that points the MCP client at the authorization server (RFC 9728 protected-resource metadata).
2. **Resolve the principal.** IdP groups map to access groups and a role using policy loaded from Postgres on every request, so a policy change applies straight away. Teams that tools are shared with come from the directory where kuriko-web reads it (`withDirectoryTeams`), otherwise from sign-in. A tool is open to someone when its sharing includes them and their grants cover every source it reads (`toolRole` in `packages/access`).
3. **Build an MCP server for this caller only** (`server.ts`). Tools they can't use aren't registered.
4. **Authorize, then read, then mask.** Data is fetched only after a grant matches, using a credential fetched by reference from the secret manager (`connectors.ts`), and masked per the caller's grants.
5. **Audit every decision**, denials included, to `audit_events`.

## Tools

MCP is for building and using tools. Admins get the builder's tools; access, people and the audit log are in Kuriko's admin pages.

| Tool | Who | What |
| --- | --- | --- |
| `whoami`, `list_connectors` | everyone | Your role, groups and data scope |
| `my_connections`, `disconnect` | everyone, when policy.yaml has per-person sources | Your own connected accounts, and links to connect others |
| `list_tools`, `open_tool` | everyone | Tools you can see, with data as you |
| `read_tool_records` | anyone who can open the tool | Its collections (with declared fields) and records |
| `add_tool_records`, `update_tool_records`, `remove_tool_records` | the tool's editors | Add or change up to 100 records a call (1,000 a day each unless `policy.yaml`'s `max_records_per_day` says otherwise), checked against declared fields; take a batch back |
| `query_data` | builders | Read real rows (masked) to learn data shapes |
| `register_tool` | builders | Register a tool, its data needs and its collections' fields; refused if outside your grants; private by default. A builder a tool is shared with may change its fields but not its data needs |
| `deploy_files`, `deploy_tool`, `deploy_status` | builders: the tool's owner, or a builder it's shared with | Build a new revision from files or an uploaded folder, as a preview only you can open, and follow its build |
| `get_tool_source` | builders: the tool's owner, or a builder it's shared with | Read back the files a tool was built from |
| `publish_tool`, `rollback_tool` | builders: the tool's owner, or a builder it's shared with | Move the tool's traffic to a preview, or back to the version live before |
| `share_tool` | owner / admin | Share with people and teams (viewers, editors or builders) and everyone (viewers or editors); never past anyone's data grants |
| `archive_tool`, `restore_tool` | owner / admin | Close a tool to everyone (records, versions and sharing kept), or open it again as it was. Removing one for good is `kuriko tools remove`, by whoever runs the install |
| `request_access` | builders | Files a request; grants nothing |

## Connect Claude Code

Tokens come from Kuriko's web app, which signs people in through the IdP. With `npm run dev:up`, `npm run dev:web` and `npm run dev:gateway` running:

```bash
claude mcp add --transport http kuriko-local http://localhost:3939/mcp
```

Then run `/mcp` in Claude Code and choose to authenticate `kuriko-local`. A browser opens: Kuriko → company SSO (locally Keycloak, e.g. `dan` / `password`) → consent → back to Claude Code. Claude Code identifies itself by its client metadata URL (CIMD), so there's no client registration, and only the clients the install's policy.yaml allows (`clients:`, by default Claude Code and Claude) can sign in. Codex, VS Code, Cursor or any other client that publishes a metadata document connect the same way once they're listed.

The gateway accepts only RS256 `at+jwt` access tokens from `OIDC_ISSUER` whose audience is `OIDC_AUDIENCE` (its own MCP URL). The integration tests point the same verifier at Keycloak directly; `test/e2e/mcp-oauth.test.ts` runs the real Claude Code flow end to end.

## Running as a container

`apps/gateway/Dockerfile` (see the root README). Set `PUBLIC_URL` to the address MCP clients use. If the gateway reaches the issuer at an internal address, set `OIDC_JWKS_URL` to fetch signing keys there; tokens must still carry exactly `OIDC_ISSUER`. Mount or inject the secrets file for the `local` cloud adapter (`KURIKO_LOCAL_SECRETS_FILE`).

## Not yet

- Connector kinds: `postgres`, `bigquery`, `snowflake` and `api` (any JSON API described in policy.yaml). Only `api` sources can be per-person (each person's own OAuth sign-in).
- Writes: `api` sources can add rows; nothing updates or deletes rows in a data source yet.
- Cloud adapters: `local`, `gcp`, `azure` and `aws` (neither installable yet, see `packages/adapters/azure` and `packages/adapters/aws`), chosen by `KURIKO_CLOUD` (`src/clouds.ts`). Each adapter package reads its own settings in its `fromEnv`.
