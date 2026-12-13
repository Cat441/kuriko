variable "prefix" {
  description = "Starts the name of everything this makes, and of every tool's function (<prefix>-tool-<id>): the gateway may act on those functions only. Lowercase letters, digits and hyphens."
  type        = string
  default     = "kuriko"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,18}[a-z0-9]$", var.prefix))
    error_message = "prefix is 3 to 20 lowercase letters, digits and hyphens, starting with a letter."
  }
}

variable "egress_lockdown" {
  description = <<-EOT
    Keep tools off the internet (on by default): every tool runs through a network connector into a
    network with no way out and no name lookups, so a tool's server can't send what it's given anywhere.
    Off: a tool can reach anything on the internet, which breaks the rule that data leaves only to the
    person's browser. Leave it on unless you've decided that's acceptable.
  EOT
  type        = bool
  default     = true
}

variable "tools_network" {
  description = "The tools' own network (with egress_lockdown): a /24 or larger, not overlapping anything you connect it to. Nothing is ever routed into or out of it."
  type        = string
  default     = "10.250.0.0/24"
  validation {
    condition     = can(cidrsubnet(var.tools_network, 2, 3)) && tonumber(split("/", var.tools_network)[1]) <= 24
    error_message = "tools_network is an IPv4 range of /24 or larger, such as 10.250.0.0/24."
  }
}

variable "log_retention_days" {
  description = "How long tools' and builds' logs are kept."
  type        = number
  default     = 30
}

variable "kms_deletion_window_days" {
  description = "How long the tokens key waits before it's deleted, once scheduled (7 to 30). Deleting it makes every stored token unreadable, so the longest wait is the default."
  type        = number
  default     = 30
  validation {
    condition     = var.kms_deletion_window_days >= 7 && var.kms_deletion_window_days <= 30
    error_message = "kms_deletion_window_days is 7 to 30."
  }
}

variable "force_destroy" {
  description = "Let `terraform destroy` delete the tools' bucket with everything in it. Only for throwaway installs."
  type        = bool
  default     = false
}

variable "tags" {
  description = "Tags for everything this makes."
  type        = map(string)
  default     = {}
}
