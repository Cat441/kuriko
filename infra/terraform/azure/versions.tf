terraform {
  required_version = ">= 1.11" # write-only attributes (the database's administrator_password_wo)
  required_providers {
    azurerm = { source = "hashicorp/azurerm", version = "5.16.0" }
    # Only for what azurerm doesn't have yet: the tools network's DNS security policy.
    azapi = { source = "Azure/azapi", version = "2.14.0" }
  }
}
