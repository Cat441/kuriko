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
  description = "The gateway's Azure settings (environment variables on its app)."
  value       = local.gateway_settings
}

output "web_url" {
  description = "Kuriko's web app. People sign in here."
  value       = local.web_url
}

output "mcp_url" {
  description = "Add to Claude Code: claude mcp add --transport http kuriko <mcp_url>"
  value       = local.mcp_url
}

output "idp_redirect_uri" {
  description = "Register this as the sign-in app's redirect URI (Entra: a Web platform redirect URI)."
  value       = "${local.web_url}/api/auth/sso/callback/idp"
}

output "migrate_job" {
  description = "The job that applies schema changes and runs policy plan and apply: az containerapp job start -n <this> -g <resource group>."
  value       = azurerm_container_app_job.migrate.name
}

output "images_registry" {
  description = "Kuriko's own images, copied in from Kuriko's registry."
  value       = azurerm_container_registry.kuriko.login_server
}
