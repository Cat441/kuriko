# What Kuriko's usage report sends

An install running Kuriko's released images sends Kuriko, the company, one small report a day. This page is the whole of it. If the code and this page disagree, that's a bug: please [report it](../SECURITY.md).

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

There are no names, email addresses, tool names, tool contents, data source names or company data. Nothing else is in the request body, and Kuriko's service refuses a report holding any other field.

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
- Running Kuriko locally (`npm run try`).
- An install running images built from source.

## Changes

A new field needs a new `format` number, a change to this page and to Kuriko's service, and a mention in the release notes. An install that starts sending the report for the first time is told by `kuriko upgrade` before it asks to go ahead.

The code: [`apps/web/src/lib/usage-report.ts`](../apps/web/src/lib/usage-report.ts) (sends), [`packages/db/src/usage-report.ts`](../packages/db/src/usage-report.ts) (counts). Kuriko's registry service receives it; it isn't in this repository.
