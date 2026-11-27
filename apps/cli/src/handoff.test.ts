import { test } from "node:test";
import assert from "node:assert/strict";
import { datasetGrantTerraform } from "./handoff.ts";

test("the hand-off is Terraform for the data's owners: read-only, one resource per dataset, and the access-block form", () => {
  const tf = datasetGrantTerraform(["acme-data.sales", "acme-data.Finance_2024"], "kuriko-gateway@acme-kuriko.iam.gserviceaccount.com");
  assert.ok(tf.includes(`resource "google_bigquery_dataset_iam_member" "kuriko_reads_acme_data_sales" {
  project    = "acme-data"
  dataset_id = "sales"
  role       = "roles/bigquery.dataViewer"
  member     = "serviceAccount:kuriko-gateway@acme-kuriko.iam.gserviceaccount.com"
}`));
  assert.match(tf, /"kuriko_reads_acme_data_finance_2024"/);
  assert.match(tf, /user_by_email = "kuriko-gateway@acme-kuriko\.iam\.gserviceaccount\.com"/);
  assert.doesNotMatch(tf, /dataEditor|dataOwner|WRITER|OWNER/);
});
