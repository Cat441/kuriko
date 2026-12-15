variable "prefix" {
  description = "Starts the name of everything this makes, including every tool's function (<prefix>-tool-<id>). Lowercase letters, digits and hyphens."
  type        = string
  default     = "kuriko"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,18}[a-z0-9]$", var.prefix))
    error_message = "prefix is 3 to 20 lowercase letters, digits and hyphens, starting with a letter."
  }
}

variable "domains" {
  description = <<-EOT
    Kuriko's names. web: where people sign in (e.g. kuriko.acme.com). gateway: where Claude connects
    (e.g. kuriko-mcp.acme.com). tools: the tools' own domain; each tool gets t-<8 hex>.<tools>. It
    must be a site apart from the gateway's (e.g. acme-tools.com, not tools.acme.com): a tool's page
    could otherwise set cookies for your whole company domain. The gateway checks this at start.
  EOT
  type = object({
    web     = string
    gateway = string
    tools   = string
  })
}

variable "dns" {
  description = <<-EOT
    Route 53 hosted zones for the names: zone_id holds web and gateway, tools_zone_id the tools domain
    (the same zone if it holds both). The module then validates the certificate and writes the records.
    Leave both null and give certificate_arn to manage DNS yourself: outputs dns_records lists what to add.
  EOT
  type = object({
    zone_id       = optional(string)
    tools_zone_id = optional(string)
  })
  default = {}
}

variable "certificate_arn" {
  description = "An ACM certificate in us-east-1 covering domains.web, domains.gateway and *.<domains.tools>, if you manage DNS yourself. Null: the module makes one, validated through dns."
  type        = string
  default     = null
}

variable "idp" {
  description = <<-EOT
    The company's identity provider (OIDC). Its client secret is never passed here: store it in Secrets
    Manager as client_secret_name before applying (README).
  EOT
  type = object({
    issuer             = string
    client_id          = string
    client_secret_name = optional(string, "kuriko-idp-client-secret")
    domain             = string # email domain(s) that sign in, comma-separated
    groups_claim       = optional(string, "groups")
    # Origins the IdP keeps its token, userinfo and key endpoints on, if not its issuer's (Cognito:
    # https://<domain>.auth.<region>.amazoncognito.com). Sign-in calls only the issuer and these.
    trusted_origins = optional(list(string), [])
  })
  validation {
    condition     = alltrue([for o in var.idp.trusted_origins : can(regex("^https://[a-z0-9.-]+(:[0-9]+)?$", o))])
    error_message = "idp.trusted_origins are origins: https://<host>, with no path."
  }
}

variable "release" {
  description = <<-EOT
    The Kuriko release this install runs. Each apply copies its images from Kuriko's registry into this
    install's own (ECR), with the access key in Secrets Manager (token_secret_name), which only the copy
    reads: never Terraform. Copying needs the aws CLI where Terraform runs. migrate_version is for
    upgrades: the migrate task runs it while the apps stay on version (README). copy = false: no
    copy; push images to image_repository yourself (development).
  EOT
  type = object({
    version           = string
    migrate_version   = optional(string)
    copy              = optional(bool, true)
    registry          = optional(string, "registry.kuriko.dev")
    repository        = optional(string, "usekuriko")
    username          = optional(string, "kuriko")
    token_secret_name = optional(string, "kuriko-release-token")
    # Sends the daily usage report (docs/telemetry.md); can't pull images. Null: no report.
    report_id = optional(string)
  })
  validation {
    condition     = alltrue([for v in compact([var.release.version, var.release.migrate_version]) : can(regex("^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$", v))])
    error_message = "version and migrate_version are image tags, e.g. 0.19.0."
  }
}

variable "data_source_secrets" {
  description = "The secrets policy.yaml names for data sources (a Snowflake key, an API token). The gateway may read each one, and no other: a name for one in this account and region, or a full ARN for one elsewhere (another account or region; its own policy must let the gateway's role read it, see output gateway_role)."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for s in var.data_source_secrets : can(regex("^([A-Za-z0-9/_+=.@-]{1,512}|arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]+)$", s))])
    error_message = "Each is a secret's name, or its full ARN."
  }
  validation {
    condition     = alltrue([for s in var.data_source_secrets : !can(regex("(^|:secret:)kuriko-", s))])
    error_message = "Names starting kuriko- are Kuriko's own secrets. Data sources use their own."
  }
}

variable "network" {
  description = "Kuriko's own network (the apps, the database, the load balancer): a /20 or larger, not overlapping networks you connect it to."
  type        = string
  default     = "10.40.0.0/16"
  validation {
    condition     = can(cidrsubnet(var.network, 4, 15)) && tonumber(split("/", var.network)[1]) <= 20
    error_message = "network is an IPv4 range of /20 or larger."
  }
}

variable "egress_lockdown" {
  description = "Keep tools off the internet (on by default). See infra/terraform/aws/tools/README.md before turning it off."
  type        = bool
  default     = true
}

variable "db_instance_class" {
  description = "The database's size. The smallest is plenty for a small team."
  type        = string
  default     = "db.t4g.micro"
}

variable "db_password_version" {
  description = "Bump to send the database owner's password (from kuriko-database-url) to the database again: a rotation."
  type        = number
  default     = 1
}

variable "deletion_protection" {
  description = "Protect the database from deletion, and keep a final snapshot. Turn off only for throwaway installs."
  type        = bool
  default     = true
}

variable "app_count" {
  description = "How many copies of the web app and of the gateway run. Two keeps each up through the loss of one."
  type        = number
  default     = 1
}

variable "tags" {
  description = "Tags for everything this makes."
  type        = map(string)
  default     = {}
}
