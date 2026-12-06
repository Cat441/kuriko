# What Kuriko's usage reports send

An install made with `kuriko install` running Kuriko's released images sends Kuriko, the company, one small report a day. Trying Kuriko on your own machine (`npm run try`) sends a different, anonymous one: [Trying Kuriko locally](#trying-kuriko-locally-npm-run-try). This page is the whole of both. If the code and this page disagree, that's a bug: please [report it](../SECURITY.md).

## The report

```json
{"format":1,"day":"2026-11-26","version":"0.15.0","builders30d":3,"publishedTools":5,"openers30d":12}
```

| Field | What it is |
|---|---|
| `format` | Which shape of report this is. Currently `1`. |
| `day` | The day it was made (UTC). |
| `version` | The Kuriko version the install runs. |
| `builders30d` | How many people deployed a new tool, or a change to one, in the last 30 days. Failed deploys count. |
| `publishedTools` | How many tools have a published version now. |
| `openers30d` | How many people opened a published tool in the last 30 days (UTC days, today included). |

Apart from the known MCP clients' short names, there are no names, email addresses, tool names, tool contents, data source names or company data. Nothing else is in the request body, and Kuriko's service refuses a report holding any other field.

## Who it comes from

The report is sent with a **report ID** that `kuriko install` and `kuriko upgrade` make from the install's access key. Kuriko uses it to tell which key, and so which install, sent the report. That key was made by a person signing in with GitHub or Google (or issued by Kuriko), so **Kuriko can link a report to that account**.

The report ID can send reports and nothing else. It can't download Kuriko's images, and the access key can't be worked out from it. It's kept in the install's Terraform variables, and kuriko-web gets it as a plain setting; kuriko-web never gets the access key.

As with any web request, Kuriko's service also sees the address the request came from.

## How long Kuriko keeps it, and why

Kuriko **keeps reports**, to see how its use changes over time, including to help decide pricing. It doesn't delete them on a schedule.

**You can ask Kuriko to delete yours:** email [help@kuriko.dev](mailto:help@kuriko.dev) from the address you made the key with, or from your company. The reports sent with your access key are then deleted from Kuriko's database. Kuriko checks first that you made the key, or speak for the company it was issued to. Its daily database backups can still hold them for about a week afterwards. An install that goes on sending will be recorded again, so also turn the report off (below) if you want that to stop. The web request itself (time and address, never the report's contents) appears in the hosting provider's request logs, which deleting reports doesn't change.

## Which part sends it, and when

**kuriko-web** sends it, to `https://registry.kuriko.dev/api/usage`. It can't read your data source credentials. The gateway, which can, never makes this call.

kuriko-web checks shortly after it starts and then every 15 minutes while it's running, and sends at most one report a day. If one doesn't get through, it tries the same report again after an hour, that day only. An install nobody uses may send nothing that day.

## Seeing every report

**Admin → Usage report** shows what a report would hold right now, and each report so far exactly as sent, with whether it got through. Reports are kept in your install's database (`usage_reports`).

## What happens if it doesn't get through

Nothing. A report that's refused, blocked by your network, or sent after the key was revoked is noted on the admin page. No tool, sign-in, command or upgrade depends on it.

## Turning it off

In your install's `policy.yaml`:

```yaml
usage_report: off
```

then `kuriko policy apply`. It takes effect at kuriko-web's next check: from then on nothing is counted for the report, recorded or sent. Reports already sent stay with Kuriko unless you ask for them to be deleted (above). Like any policy change it's made by someone who operates the install, and it's in the audit log. `usage_report: on`, or leaving the line out, turns it back on.

**The first report waits a day** after Kuriko is installed, or after the upgrade that brings this setting, so you can turn it off before anything is sent.

## When there's no report

- `usage_report: off` in `policy.yaml`.
- Running Kuriko locally. `npm run try` sends its own report instead (below); kuriko-web and the gateway never do.
- An install running images built from source.
- An install set up with the Terraform module and no `kuriko install`. It has no report ID, so nothing is sent.

## Trying Kuriko locally (`npm run try`)

`npm run try` sends Kuriko an anonymous report of how far that session of trying Kuriko got, so Kuriko can see whether trying it works and where people stop. It says so when it starts.

```json
{"format":1,"installId":"8f0e…","sessionId":"2b41…","version":"0.16.0","os":"darwin","node":24,"day":"2026-11-30","stage":"running","failedAt":null,"minutes":23,"stopped":true,"signedIn":true,"mcpConnected":true,"mcpClients":["claude-code"],"deploys":2,"deploysReady":1,"minutesToFirstDeploy":14,"published":1,"toolsOpened":1}
```

| Field | What it is |
|---|---|
| `format` | Which shape of report this is. Currently `1`. |
| `installId` | A random ID made the first time `npm run try` runs on this machine, and kept in `~/.kuriko/local-usage.json`. It links one machine's sessions, so Kuriko can see whether people come back. Nothing else about the machine is in it. |
| `sessionId` | A random ID for this run of `npm run try`. |
| `version` | The checkout's Kuriko version. |
| `os`, `node` | `darwin`, `linux` or `win32`, and Node's major version. |
| `day` | The day the session started (UTC). |
| `stage` | `starting`, `running`, or `failed`, when a step before Kuriko was up failed. |
| `failedAt` | Which step: `dependencies`, `docker`, `ports`, `setup` or `start`. Otherwise `null`. |
| `minutes` | How long the session has run, in whole minutes. |
| `stopped` | Whether it was stopped (Ctrl-C, or the terminal closing). `false` can mean it's still running or was cut off. |
| `signedIn` | Whether someone signed in to kuriko-web. |
| `mcpConnected` | Whether an MCP client (Claude Code, Codex, Cursor, …) signed in to the gateway. |
| `mcpClients` | Which ones, by the short names `policy.yaml` uses for the clients Kuriko knows (`claude-code`, `claude`, `codex`, `chatgpt`, `vscode`, `cursor`, `lovable`), or `other`. A client Kuriko doesn't know by name is never named: its address could say whose it is. |
| `deploys`, `deploysReady` | Deploys started, and those that finished. |
| `minutesToFirstDeploy` | Minutes from the start to the first deploy, or `null`. |
| `published` | Times a tool was published. |
| `toolsOpened` | Published tools someone opened. |

Everything is counted from the session's start, from Kuriko's own tables in the local database. Apart from the known MCP clients' short names, there are no names, email addresses, tool names, tool contents, data source names, identity provider settings or data. Nothing else is in the request body, and Kuriko's service refuses a report holding any other field.

**When it's sent.** A session is one report that's sent again as it changes: once Kuriko is up, when a field above changes (checked every 15 seconds), every 10 minutes while it runs, and when it stops or a step fails. Kuriko keeps only the newest copy of each session. Each copy is saved to `~/.kuriko/local-usage.json` before it's sent, and the next `npm run try` sends any session that didn't get through. A send waits 3 seconds at most (2 when stopping), and nothing depends on it.

**Who it comes from.** No key or account: the report carries only the two random IDs. Kuriko's service also sees the address the request came from, as any web request does, and doesn't keep it with the report.

**How long Kuriko keeps it.** 180 days from a session's last report. To have your machine's sessions deleted sooner, email [help@kuriko.dev](mailto:help@kuriko.dev) with the `installId` from `~/.kuriko/local-usage.json`.

**Turning it off.** Run it as `KURIKO_TELEMETRY=off npm run try`, or set `DO_NOT_TRACK=1`. It's also off when `CI` is set. When it's off nothing is counted, saved or sent, and sessions saved earlier that didn't get through are dropped. `KURIKO_TELEMETRY=debug` prints each report instead of sending it.

The code: [`dev/local-usage.ts`](../dev/local-usage.ts).

## Changes

A new field needs a new `format` number, a change to this page and to Kuriko's service, and a mention in the release notes. An install that starts sending the report for the first time is told by `kuriko upgrade` before it asks to go ahead.

The code: [`apps/web/src/lib/usage-report.ts`](../apps/web/src/lib/usage-report.ts) (sends), [`packages/db/src/usage-report.ts`](../packages/db/src/usage-report.ts) (counts). Kuriko's registry service receives it; it isn't in this repository.
