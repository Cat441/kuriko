variable "subscription_id" {
  description = "The Azure subscription Kuriko installs into."
  type        = string
}

variable "name" {
  description = "A short name for this install (lowercase letters and digits, 3 to 11), e.g. \"acme\". The registry, storage account and database server need names unique across Azure: they are made from this unless named below."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,10}$", var.name))
    error_message = "name must be 3 to 11 lowercase letters and digits, starting with a letter."
  }
}

variable "resource_group_name" {
  description = <<-EOT
    An existing resource group for Kuriko itself: its network, database and (later) its gateway and
    web apps. The gateway can't change anything in it.
  EOT
  type        = string
}

variable "tools_resource_group_name" {
  description = <<-EOT
    An existing resource group, of its own, for tools: their Container Apps environment and apps,
    their image registry and their uploaded sources. The gateway can make and change tools' apps here
    and nowhere else, so nothing else should go in it.
  EOT
  type        = string
}

variable "location" {
  description = "The region for everything. Defaults to the resource group's."
  type        = string
  default     = null
}

variable "key_vault_id" {
  description = <<-EOT
    An existing Key Vault for Kuriko (Azure RBAC permissions, purge protection on). Terraform makes
    Kuriko's two keys in it; Kuriko's own secrets go in it too. Whoever applies needs Key Vault Crypto
    Officer on it.
  EOT
  type        = string
}

variable "address_space" {
  description = "Kuriko's own virtual network (the gateway, the database). A /22 or larger; it must not overlap tools_address_space or networks you peer with."
  type        = string
  default     = "10.40.0.0/22"
}

variable "tools_address_space" {
  description = "The tools' own virtual network, peered with Kuriko's. A /22 or larger."
  type        = string
  default     = "10.41.0.0/22"
}

variable "tools_egress_lockdown" {
  description = <<-EOT
    Stop tools sending anything out: no connections out of their network and no name lookups but
    the few Azure needs, so data reaches tools only through the gateway and leaves only to the
    person's browser (README, security review S6). Needs a Premium registry (about $50 a month more)
    for a private way to pull images. Off: a Basic registry, and tools can reach the internet. See the
    threat model before turning it off.
  EOT
  type        = bool
  default     = true
}

variable "log_analytics_workspace_id" {
  description = "An existing Log Analytics workspace for Kuriko's and tools' logs. Null: the module makes one (kuriko-logs, 30 days' retention)."
  type        = string
  default     = null
}

variable "db_sku" {
  description = "The database server's size. The smallest burstable one is plenty for a small team."
  type        = string
  default     = "B_Standard_B1ms"
}

variable "db_password" {
  description = "The database administrator's password, from Kuriko's vault (see the README). Write-only: never stored in state, and only sent when db_password_version changes."
  type        = string
  sensitive   = true
  ephemeral   = true
  default     = null
}

variable "db_password_version" {
  description = "Bump to send db_password to the database again (a rotation)."
  type        = number
  default     = 1
}

variable "deletion_protection" {
  description = "Lock the database against deletion (a CanNotDelete lock). Turn off only for throwaway installs."
  type        = bool
  default     = true
}

variable "data_source_secrets" {
  description = <<-EOT
    The secrets policy.yaml names for data sources: the gateway can read each of these, and no other
    secret. key_vault_id defaults to Kuriko's vault.
  EOT
  type = list(object({
    name         = string
    key_vault_id = optional(string)
  }))
  default = []
}

variable "registry_name" {
  description = "The tools' registry's name, if not <name>kuriko."
  type        = string
  default     = null
}

variable "images_registry_name" {
  description = "The registry for Kuriko's own images, if not <name>kurikoimages."
  type        = string
  default     = null
}

variable "storage_account_name" {
  description = "The storage account for uploaded sources, if not <name>kuriko."
  type        = string
  default     = null
}

variable "db_server_name" {
  description = "The database server's name, if not <name>-kuriko."
  type        = string
  default     = null
}

variable "tags" {
  description = "Tags for every resource Kuriko's Terraform makes."
  type        = map(string)
  default     = {}
}

variable "release" {
  description = <<-EOT
    The Kuriko release this install runs. Its images are copied from Kuriko's registry into this
    install's own registry with the install's access key, which stays in Kuriko's vault
    (token_secret_name) and reaches Terraform only as an ephemeral value: never state or the plan.
    migrate_version is for upgrades: the migrate job runs it while the apps stay on version (README).
  EOT
  type = object({
    version           = string
    migrate_version   = optional(string)
    registry          = optional(string, "registry.kuriko.dev")
    repository        = optional(string, "usekuriko")
    username          = optional(string, "kuriko")
    token_secret_name = optional(string, "kuriko-release-token") # null: the registry needs no sign-in
    # Sends the daily usage report (docs/telemetry.md); can't pull images. Null: no report.
    report_id = optional(string)
  })
  validation {
    condition     = alltrue([for v in compact([var.release.version, var.release.migrate_version]) : can(regex("^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$", v))])
    error_message = "version and migrate_version are image tags, e.g. 0.19.0."
  }
}

variable "idp" {
  description = <<-EOT
    The company's identity provider (OIDC), e.g. Entra ID: issuer https://login.microsoftonline.com/<tenant id>/v2.0.
    The client secret is not passed here: it's stored in Kuriko's vault as client_secret_name first.
  EOT
  type = object({
    issuer             = string
    client_id          = string
    client_secret_name = optional(string, "kuriko-idp-client-secret")
    domain             = string # email domain(s) that sign in, comma-separated
    groups_claim       = optional(string, "groups")
  })
}

variable "tool_address_tags" {
  description = "Labels on the gateway's app, one per tool's own address (https://kuriko-gateway---<tag>.<environment domain>). Kept by kuriko install and upgrade; never remove one a tool has."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for t in var.tool_address_tags : can(regex("^t-[0-9a-f]{8}$", t))]) && length(var.tool_address_tags) == length(distinct(var.tool_address_tags))
    error_message = "Each tool address tag is t- and 8 hex digits, listed once."
  }
}

variable "tool_address_count" {
  description = "How many tool addresses this module makes, on top of tool_address_tags: how many tools the install can hold at once. Raise it, never lower it (lowering drops the last ones, and Terraform can't see whether a tool has them). Installing with Terraform only, 200 is a good start."
  type        = number
  default     = 0
  validation {
    condition     = var.tool_address_count == floor(var.tool_address_count) && var.tool_address_count >= 0 && var.tool_address_count <= 1000
    error_message = "tool_address_count is a whole number from 0 to 1000."
  }
}
