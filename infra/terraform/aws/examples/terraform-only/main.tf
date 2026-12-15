# Kuriko in your own AWS account, applied from your own repo and pipeline: no `kuriko install`.
# Copy this folder into your repo, fill in the variables, and apply it the way you apply the rest of
# your infrastructure. Kuriko's secrets go in Secrets Manager first (see the guide, "Before the first
# apply"); none of them go in this file, and only the deploy events' key is kept in Terraform state.
#
# Two versions have to match: the `?ref=` below (the module) and `kuriko_version` (the images). Both
# are the release you run, e.g. v0.19.0 and 0.19.0. Upgrading means changing both: see "Upgrading" in
# the guide (the migrate task moves first, with migrate_version). Applying needs the aws CLI, which
# copies Kuriko's images into your account.

terraform {
  required_version = ">= 1.11" # the module uses write-only attributes and ephemeral values
  required_providers {
    aws = { source = "hashicorp/aws", version = "6.75.0" }
  }
  backend "s3" {
    bucket       = "acme-terraform-state" # your own state storage
    key          = "kuriko.tfstate"
    region       = "eu-west-2"
    use_lockfile = true
  }
}

variable "region" {
  type    = string
  default = "eu-west-2"
}
variable "kuriko_version" { type = string } # a Kuriko release, e.g. "0.19.0"
variable "migrate_version" {                # only while upgrading: the new release, ahead of kuriko_version
  type    = string
  default = null
}
variable "idp_issuer" { type = string }    # your identity provider, e.g. "https://login.microsoftonline.com/<tenant>/v2.0"
variable "idp_client_id" { type = string } # the sign-in app you registered
variable "idp_domain" { type = string }    # your company's email domain, e.g. "acme.com"
variable "zone_id" { type = string }       # the Route 53 zone holding kuriko.acme.com and kuriko-mcp.acme.com
variable "tools_zone_id" { type = string } # the zone for the tools' own domain (acme-tools.com)

provider "aws" {
  region = var.region
}

# CloudFront's certificate is made in us-east-1, whatever the region.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"
}

module "kuriko" {
  source    = "github.com/UseKuriko/kuriko//infra/terraform/aws?ref=v0.19.0"
  providers = { aws = aws, aws.us_east_1 = aws.us_east_1 }

  prefix = "kuriko"
  domains = {
    web     = "kuriko.acme.com"
    gateway = "kuriko-mcp.acme.com"
    tools   = "acme-tools.com" # a site of its own, not a subdomain of acme.com
  }
  dns = { zone_id = var.zone_id, tools_zone_id = var.tools_zone_id }

  release = {
    version         = var.kuriko_version
    migrate_version = var.migrate_version
  }
  idp = {
    issuer    = var.idp_issuer
    client_id = var.idp_client_id
    domain    = var.idp_domain
  }

  data_source_secrets = [] # the secrets your policy.yaml names for data sources, e.g. ["hubspot-token"]
}

output "web_url" { value = module.kuriko.web_url }
output "mcp_url" { value = module.kuriko.mcp_url }
output "idp_redirect_uri" { value = module.kuriko.idp_redirect_uri } # give this to your sign-in app
output "migrate_command" { value = module.kuriko.migrate_command }   # after the first apply, and each upgrade
