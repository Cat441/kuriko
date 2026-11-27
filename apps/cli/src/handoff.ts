// What Kuriko needs from whoever manages the company's data, as the Terraform they'd add to their own
// config. Kuriko only changes its own project; access to anything else is granted by its owners, in
// their repo and their review, so a later terraform apply of theirs never undoes it.

/** A Terraform resource name from project.dataset: kuriko_reads_<project>_<dataset>. */
const resourceName = (d: string) => `kuriko_reads_${d.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "")}`;

/**
 * Read access for Kuriko's gateway to each dataset (project.dataset), as Terraform, then the same as
 * an access block for configs that list a dataset's access on the dataset itself (those are
 * authoritative, and Terraform can't mix them with google_bigquery_dataset_iam_member).
 */
export function datasetGrantTerraform(datasets: string[], gatewayEmail: string): string {
  const resources = datasets.map((d) => {
    const [project, dataset] = d.split(".") as [string, string];
    return `resource "google_bigquery_dataset_iam_member" "${resourceName(d)}" {
  project    = "${project}"
  dataset_id = "${dataset}"
  role       = "roles/bigquery.dataViewer"
  member     = "serviceAccount:${gatewayEmail}"
}`;
  });
  return `${resources.join("\n\n")}

# If ${datasets.length === 1 ? "that dataset's" : "a dataset's"} Terraform lists access { } blocks on google_bigquery_dataset instead, add this
# block there (mixing the two makes Terraform remove one or the other):
#
#   access {
#     role          = "READER"
#     user_by_email = "${gatewayEmail}"
#   }`;
}
