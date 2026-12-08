# @kuriko/adapter-gcp

| Interface | GCP | Notes |
| --- | --- | --- |
| `Runtime` | Cloud Run (one service per tool, `tool-<id>`) | Deploy adds a revision with 0% traffic and a tag; the tag's URL is the preview. Promote pins 100% to one revision; rollback pins the one live before (history kept in the `kuriko.dev/promotions` annotation). Before the first promote a placeholder revision holds the traffic. Tools run as a service account with no roles. |
| `Secrets` | Secret Manager, read-only | Refs are `projects/<p>/secrets/<name>`, validated strictly. |
| `Keys` | Cloud KMS | The context is the additional authenticated data, so a ciphertext only opens with its own context. |
| `bigquery` | The gateway's own service account | For BigQuery data sources, read without a secret. Its fetch refuses any address but `https://bigquery.googleapis.com` before getting a token, and never follows a redirect. |

Talks to Google's REST APIs with `google-auth-library` (Application Default Credentials), not the gRPC client libraries, to keep the gateway image small.

## Contract tests against a real project

The offline tests run with `npm test`. The contract needs a throwaway project with these fixtures (once):

```bash
P=kuriko-test-4821; R=europe-west2
gcloud services enable run.googleapis.com secretmanager.googleapis.com cloudkms.googleapis.com iam.googleapis.com --project=$P
gcloud iam service-accounts create kuriko-tools --project=$P
printf 'contract-secret-value' | gcloud secrets create kuriko-contract-secret --data-file=- --project=$P
gcloud kms keyrings create kuriko --location=$R --project=$P
gcloud kms keys create user-tokens --keyring=kuriko --location=$R --purpose=encryption --project=$P
```

Then `KURIKO_GCP_TEST_PROJECT=$P npm run test:gcp` (about 3 minutes; it deletes every service it creates).
