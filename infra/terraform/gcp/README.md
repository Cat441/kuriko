# Kuriko on GCP (Terraform)

Installs Kuriko into one GCP project: Cloud Run (web, gateway, migrate job), Cloud SQL Postgres 17, Secret Manager, Cloud KMS, Artifact Registry, and three service accounts. The IAM layout is the security model; see the header of `main.tf`.

Before applying, the security team creates the IdP client secret (it never passes through Terraform):

```bash
printf '%s' "$CLIENT_SECRET" | gcloud secrets create kuriko-idp-client-secret --data-file=- --project=$PROJECT
```

Data source credentials go in Secret Manager the same way, under any name (an existing one is fine). The install's `policy.yaml` names them, and `kuriko policy apply` lets the gateway read exactly those secrets, and nothing else.

Cloud Run URLs are deterministic (`https://kuriko-web-<project number>.<region>.run.app`), so the IdP redirect URI is known before the first apply: `terraform output idp_redirect_uri`.

Works with organizations that enforce domain-restricted sharing: the two public services turn off Cloud Run's invoker check rather than granting `allUsers`.
