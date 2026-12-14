# Kuriko on AWS: the web app people sign in to, the gateway Claude connects to, the migrate task, the
# database, and (through ./tools) everywhere tools are built and run. See README.md.
#
# Who can do what:
#   <prefix>-gateway   the tools' side (./tools gateway_policy), its own database URL, the deploy events'
#                      key, and each data source secret listed, one by one. The only identity that reads
#                      credentials.
#   <prefix>-web       nothing at all in AWS: ECS gives it its three secrets at start.
#   <prefix>-migrate   CloudTrail's event history only (who started a policy apply). ECS gives it the owner's
#                      database URL and the others at start.
#   tools              may only write their logs (./tools).
#   Each app's secrets are fetched by ECS with a role of its own, which reads only that app's.

data "aws_caller_identity" "this" {}
data "aws_region" "this" {}
data "aws_partition" "this" {}

locals {
  account   = data.aws_caller_identity.this.account_id
  region    = data.aws_region.this.region
  partition = data.aws_partition.this.partition
  tags      = merge({ "managed-by" = "kuriko" }, var.tags)

  web_url     = "https://${var.domains.web}"
  gateway_url = "https://${var.domains.gateway}"
  issuer      = "${local.web_url}/api/auth"
  mcp_url     = "${local.gateway_url}/mcp"
}

module "tools" {
  source          = "./tools"
  prefix          = var.prefix
  egress_lockdown = var.egress_lockdown
  force_destroy   = !var.deletion_protection
  tags            = local.tags
}

# Kuriko's own secrets, made before the first apply (README). Looked up by name, so a missing one stops
# the plan, saying which. Their values never pass through Terraform, apart from the owner's database
# password, read here as an ephemeral value: never in state or the plan.
locals {
  kuriko_secrets = {
    database_url         = "kuriko-database-url"
    web_database_url     = "kuriko-web-database-url"
    gateway_database_url = "kuriko-gateway-database-url"
    auth_secret          = "kuriko-auth-secret"
    idp_client_secret    = var.idp.client_secret_name
  }
}

data "aws_secretsmanager_secret" "kuriko" {
  for_each = local.kuriko_secrets
  name     = each.value
}

data "aws_secretsmanager_secret" "data_sources" {
  for_each = toset(var.data_source_secrets)
  # A name, or the ARN of one elsewhere (its partial ARN won't do: Secrets Manager needs the whole one).
  arn  = startswith(each.value, "arn:") ? each.value : null
  name = startswith(each.value, "arn:") ? null : each.value
}
