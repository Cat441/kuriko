terraform {
  required_version = ">= 1.11" # write-only attributes (the database's administrator_password_wo)
  required_providers {
    azurerm = { source = "hashicorp/azurerm", version = "5.16.0" }
    # For what azurerm doesn't have: the tools network's DNS security policy, copying images in, and
    # moving the gateway's traffic and tool addresses to a new revision.
    azapi  = { source = "Azure/azapi", version = "2.14.0" }
    random = { source = "hashicorp/random", version = "3.8.1" }
    time   = { source = "hashicorp/time", version = "0.13.1" }
  }
}
