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
  description = "An existing Log Analytics workspace for Kuriko's and tools' logs. Null: logs are only streamed live, never kept."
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
