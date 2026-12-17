# Kuriko on AWS: the tools' side (Terraform)

Where tools are built and run, and exactly what the gateway may do there. The install's own module (`infra/terraform/aws`, #268) uses this one; on its own, it's what the AWS adapter's real tests run against (`test-fixture/`). It needs the `aws` provider configured for the install's account and region.

## What it makes, and why

| | |
| --- | --- |
| **The tools' bucket** (`<prefix>-tools-<account>-<region>`) | Uploaded sources (`sources/`, gone after 3 days unless kept), kept sources (`kept/`), and built zips (`artifacts/`). Versioned, because Lambda only runs zips from a versioned bucket. Private, encrypted, TLS only. Lambda may read `artifacts/` for this install's tool functions only: it checks that when a revision is made, as well as fetching the zip as the gateway. |
| **Kuriko's build project** (`<prefix>-tool-builds`) | CodeBuild, ARM, privileged for `docker build`. Its role reads sources and writes zips and its log, nothing else. Each build brings the adapter's own buildspec, which keeps a tool's own build steps away from those credentials. |
| **What tools run as** (`<prefix>-tools`) | Every tool's role. Its trust names Lambda only: with an `aws:SourceAccount` condition, Lambda can't take it (nor the connector's role). Lambda puts a role's credentials where a tool's code can read them, so this one may only write the tools' logs (`/<prefix>/tools` and the `.local` group Lambda also writes to). |
| **No way out** (`egress_lockdown`, on by default) | The tools' own network: no internet gateway, no NAT, no routes, no name lookups, and a security group that lets nothing out. Every tool runs through a network connector into it, so a tool reaches nothing, not even DNS. Logs still arrive: Lambda delivers them from outside. Off: tools can reach the internet, which breaks the rule that data leaves only to the person's browser. |
| **The tokens key** (`alias/<prefix>-user-tokens`) | KMS, rotated yearly, seals people's connection tokens. Losing it makes every stored token unreadable, so once scheduled it waits 30 days before it's deleted (`kms_deletion_window_days`). |
| **`gateway_policy_arn`** | Everything the gateway may do here, for the install's module to attach to the gateway's role. See below. |

## What the gateway may do

- Make, change and remove functions named `<prefix>-tool-*` (their revisions and endpoints), and call their endpoints. Nothing else in Lambda.
- Create and change endpoints that take signed requests only (`IamAuth`). The adapter never makes any other kind; this makes sure the gateway's role can't either, even by mistake.
- Run tools as the tools' role and no other (`iam:PassRole`, to Lambda only).
- With `egress_lockdown`: put tools behind a network connector. AWS can't limit which connector (`lambda:PassNetworkConnector` takes no resource), and it can't require one either. The adapter always uses this one; a role that could make functions without it could give a tool the internet. Only the install's admins can make other connectors.
- In the bucket: read and write sources, kept sources and zips, list the bucket and its versions, and delete versions (forgetting a tool). Reading versions of zips is for Lambda: it fetches a tool's zip with the permissions of whoever deploys it.
- Start and read builds of its own project, and read their logs.
- Use the tokens key to seal and open people's tokens (`GenerateDataKey`, `Decrypt`).

Kuriko's own secrets and data sources' secrets are granted by the install's module, one by one.

## Outputs

- `gateway_policy_arn`: attach to the gateway's role.
- `gateway_settings`: the gateway's `KURIKO_AWS_*` settings for this side (region, account, prefix, bucket, build project, tools' role and logs, KMS key, and the connector's versioned ARN).
- `bucket`, `build_project`: for the deploy events' rules.

## Testing it

`test-fixture/` applies this module with prefix `kuriko-test`, and adds a stand-in for the gateway's role with only `gateway_policy` and one test secret. The adapter's real tests run as that role: see "Against real AWS" in `packages/adapters/aws/README.md`.
