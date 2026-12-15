# @kuriko/adapter-aws

Work in progress (#168). So far it reads secrets and seals people's tokens. It isn't a whole `CloudAdapter` yet: the builder, the runtime (on Lambda Web Functions), tools' addresses, the Terraform and the installer come next.

| Interface | AWS | Notes |
| --- | --- | --- |
| `Secrets` | Secrets Manager, read-only | Kuriko's own secrets are named in the install's own account and region (`ref(name)` gives just the name). A data source's ref is a secret's full ARN: in the install's own account and region, or listed in the install's `data_source_secrets` (exact ARNs, or prefixes ending in `*`), so a team can keep a secret where it already is, in another account or region. Anything else is refused before AWS is called. A version is a version id or a staging label (`AWSPREVIOUS`). |
| `Keys` | Envelope encryption: AES-256-GCM locally, with a data key from KMS (`GenerateDataKey`) | KMS's own `Encrypt` takes at most 4 KB, which a token set can pass. The context is bound twice: as the data key's KMS encryption context, and as GCM's additional data. Decrypt always names the install's key, so a ciphertext from any other key is refused, and nothing in a ciphertext picks a key or an address. KMS's encrypted data key names its key version, so ciphertexts keep opening after the key rotates. |

The context goes to KMS as encryption context, so **CloudTrail records it with every decrypt**. Kuriko's contexts say whose token and for which connection (`user:<email>/<connector>`), which is useful to a security team auditing token use, and is also people's email addresses in the install's CloudTrail.

## Secrets this install can't read

The gateway is granted secrets one by one, never all of them (rule 1). Checked against real AWS, with a role that may read `kuriko-test/*` only:

- a missing secret under its grant answers `ResourceNotFoundException`;
- any secret outside it, whether it exists or not, answers `AccessDeniedException`, so AWS never says whether it exists.

Both read as `NotFoundError`. The message says the secret may exist but not be granted.

## How it calls AWS

Without AWS's SDK, which would add megabytes to the gateway image for a few requests: KMS and Secrets Manager are JSON APIs, called with a signed `POST` to the service's endpoint in the region, with no redirects followed.

- **Signing** (`sigv4.ts`) is AWS Signature Version 4, checked against AWS's own test suite (`sigv4-vectors.json`, from `aws-c-auth`, Apache-2.0) and against real KMS and Secrets Manager.
- **Credentials** come from the environment (as Lambda gives a function its role's), else the container credentials endpoint (as ECS gives a task its role's; a full URI must be HTTPS or on the machine or ECS's address), else the signed-in AWS CLI (`aws configure export-credentials`, which follows `AWS_PROFILE`). They're cached until five minutes before they expire, and never logged.

## Against real AWS

The offline tests run with `npm test`, against a fake KMS and Secrets Manager. The real check (secrets and keys only; the full contract comes with the rest of the adapter) needs a throwaway key and secret, made as an account signed in with the AWS CLI:

```bash
export AWS_PROFILE=<a test account's profile> AWS_REGION=eu-west-2
KEY=$(aws kms create-key --description "Kuriko adapter test (throwaway)" --query KeyMetadata.Arn --output text)
aws secretsmanager create-secret --name kuriko-contract-secret --secret-string contract-secret-value
```

Then `KURIKO_AWS_TEST_KMS_KEY=$KEY npm run test:aws`. It rotates the key once each run (KMS allows a few on-demand rotations per key). Afterwards:

```bash
aws secretsmanager delete-secret --secret-id kuriko-contract-secret --force-delete-without-recovery
aws kms schedule-key-deletion --key-id $KEY --pending-window-in-days 7
```

A KMS key can't be deleted at once: it waits at least 7 days, costing a little until then.
