output "gateway_identity" {
  description = "The gateway's managed identity. The gateway's app runs as it (AZURE_CLIENT_ID is client_id)."
  value = {
    id           = azurerm_user_assigned_identity.gateway.id
    client_id    = azurerm_user_assigned_identity.gateway.client_id
    principal_id = azurerm_user_assigned_identity.gateway.principal_id
  }
}

output "gateway_environment_id" {
  description = "The Container Apps environment the gateway runs in, in Kuriko's own network."
  value       = azurerm_container_app_environment.kuriko.id
}

output "tool_pull_token" {
  description = "The registry token tools' images are pulled with, and the secret its password goes in (README, \"After the first apply\")."
  value = {
    registry = azurerm_container_registry.tools.name
    token    = azurerm_container_registry_token.tool_pull.name
    secret   = azurerm_key_vault_secret.tool_pull.name
    vault    = data.azurerm_key_vault.kuriko.name
  }
}

output "tools_registry" {
  description = "The tools' registry's address. Kuriko's doorman image goes in it too, so tools' apps pull it the private way."
  value       = azurerm_container_registry.tools.login_server
}

output "database" {
  description = "Where the database is: inside Kuriko's network only. The administrator is kuriko."
  value = {
    host = azurerm_postgresql_flexible_server.kuriko.fqdn
    name = azurerm_postgresql_flexible_server_database.kuriko.name
    user = azurerm_postgresql_flexible_server.kuriko.administrator_login
  }
}

output "gateway_settings" {
  description = "The gateway's Azure settings (environment variables), but for the doorman image and tool address tags, which come with the gateway's app."
  value = {
    KURIKO_AZURE_SUBSCRIPTION      = var.subscription_id
    KURIKO_AZURE_RESOURCE_GROUP    = data.azurerm_resource_group.tools.name
    KURIKO_AZURE_LOCATION          = local.location
    KURIKO_AZURE_TOOLS_ENVIRONMENT = azurerm_container_app_environment.tools.name
    KURIKO_AZURE_GATEWAY_SUBNET    = local.gateway_cidr
    KURIKO_AZURE_REGISTRY          = azurerm_container_registry.tools.name
    KURIKO_AZURE_STORAGE_ACCOUNT   = azurerm_storage_account.sources.name
    KURIKO_AZURE_SOURCES_CONTAINER = azurerm_storage_container.sources.name
    KURIKO_AZURE_KEY_VAULT         = trimsuffix(data.azurerm_key_vault.kuriko.vault_uri, "/")
    KURIKO_AZURE_USER_TOKENS_KEY   = azurerm_key_vault_key.user_tokens.name
    KURIKO_AZURE_INVOKE_KEY        = azurerm_key_vault_key.tool_invoke.name
    KURIKO_AZURE_PULL_SECRET       = azurerm_key_vault_secret.tool_pull.name
    # Other vaults that hold data sources' secrets (Kuriko's own is always readable).
    KURIKO_AZURE_DATA_SOURCE_VAULTS = join(",", distinct([for s in var.data_source_secrets : "https://${provider::azurerm::parse_resource_id(s.key_vault_id)["resource_name"]}.vault.azure.net" if s.key_vault_id != null && s.key_vault_id != var.key_vault_id]))
  }
}
