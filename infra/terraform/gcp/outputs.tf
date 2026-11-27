output "web_url" {
  description = "Kuriko's web app. People sign in here."
  value       = local.web_url
}

output "mcp_url" {
  description = "Add to Claude Code: claude mcp add --transport http kuriko <mcp_url>"
  value       = local.mcp_url
}

output "idp_redirect_uri" {
  description = "Register this as the OAuth redirect URI in the IdP app."
  value       = "${local.web_url}/api/auth/sso/callback/idp"
}

output "image_repository" {
  description = "Kuriko's own images, in development installs (releases come through release_repository)."
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.kuriko.repository_id}"
}

output "web_service_account" {
  description = "Give this identity the Groups Reader admin role in Google Workspace when groups_source is google-workspace."
  value       = google_service_account.web.email
}

output "migrate_job" {
  description = "Cloud Run job that applies schema changes; `kuriko install` also runs admin tasks with it."
  value       = google_cloud_run_v2_job.migrate.name
}

output "release_repository" {
  description = "Where released images are pulled from (set when release_registry is), e.g. <this>/usekuriko/gateway:0.1.0."
  value       = var.release_registry == null ? null : "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.releases[0].repository_id}"
}

output "tools_repository" {
  description = "Images of the tools people build, pushed by kuriko-builder."
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.tools.repository_id}"
}

output "gateway_service_account" {
  description = "The one identity that reads company data. Grant it read access to data Kuriko should reach (e.g. a BigQuery dataset), in the Terraform that owns that data."
  value       = google_service_account.gateway.email
}

output "gateway_member" {
  description = "The gateway as an IAM member, e.g. member = module.kuriko.gateway_member on a google_bigquery_dataset_iam_member."
  value       = google_service_account.gateway.member
}
