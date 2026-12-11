# Kuriko on Azure: the foundations. Two existing resource groups: Kuriko's own, and one for tools only.
#
# Who can do what (README "Rules that don't bend", enforced here by Azure RBAC):
#   kuriko-gateway    reads data source credentials (only the secrets listed in data_source_secrets,
#                     granted one by one), uses Kuriko's two keys, runs tools: makes and changes tools'
#                     apps and builds their images, in the tools' resource group only. Nothing in
#                     Kuriko's own group, so it can't change itself, the database or the network.
#   tools             nothing: no identity at all. Their images are pulled with a pull-only registry
#                     token the gateway reads from Kuriko's vault and gives the platform, never a
#                     container. (An identity would need sign-in traffic out of the tools' network,
#                     which is a way out for data: tried on 2026-12-09.)
#   Tools reach data only through the gateway.

provider "azurerm" {
  subscription_id = var.subscription_id
  # The sources' storage account takes no shared keys: Terraform reaches its data with Entra too.
  storage_use_azuread = true
  features {}
}

provider "azapi" {
  subscription_id = var.subscription_id
}

data "azurerm_resource_group" "kuriko" {
  name = var.resource_group_name
}

data "azurerm_resource_group" "tools" {
  name = var.tools_resource_group_name
}

data "azurerm_key_vault" "kuriko" {
  name                = provider::azurerm::parse_resource_id(var.key_vault_id)["resource_name"]
  resource_group_name = provider::azurerm::parse_resource_id(var.key_vault_id)["resource_group_name"]
}

locals {
  location        = coalesce(var.location, data.azurerm_resource_group.kuriko.location)
  tags            = merge({ "managed-by" = "kuriko" }, var.tags)
  registry        = coalesce(var.registry_name, "${var.name}kuriko")
  images_registry = coalesce(var.images_registry_name, "${var.name}kurikoimages")
  storage         = coalesce(var.storage_account_name, "${var.name}kuriko")
  db_server       = coalesce(var.db_server_name, "${var.name}-kuriko")
  gateway_cidr    = cidrsubnet(var.address_space, 2, 0)        # a /24 in the default /22
  db_cidr         = cidrsubnet(var.address_space, 4, 4)        # a /26
  tools_cidr      = cidrsubnet(var.tools_address_space, 1, 0)  # a /23: tools' apps scale out in here
  endpoints       = cidrsubnet(var.tools_address_space, 5, 16) # a /27, for the registry's private endpoint
  log_workspace   = coalesce(var.log_analytics_workspace_id, one(azurerm_log_analytics_workspace.kuriko[*].id))
}

# Kuriko's and tools' logs, kept 30 days, unless you give a workspace of your own.
resource "azurerm_log_analytics_workspace" "kuriko" {
  count               = var.log_analytics_workspace_id == null ? 1 : 0
  name                = "kuriko-logs"
  resource_group_name = data.azurerm_resource_group.kuriko.name
  location            = local.location
  sku                 = "PerGB2018"
  retention_in_days   = 30
  tags                = local.tags
}

check "key_vault" {
  assert {
    condition     = data.azurerm_key_vault.kuriko.rbac_authorization_enabled && data.azurerm_key_vault.kuriko.purge_protection_enabled
    error_message = "Kuriko's Key Vault must use Azure RBAC permissions (Kuriko grants each identity single keys and secrets) and have purge protection on (losing the user-tokens key makes every stored token unreadable)."
  }
}

# ---------------------------------------------------------------- identities

resource "azurerm_user_assigned_identity" "gateway" {
  name                = "kuriko-gateway"
  resource_group_name = data.azurerm_resource_group.kuriko.name
  location            = local.location
  tags                = local.tags
}

# ---------------------------------------------------------------- networks

# Kuriko's own network: the gateway (and, later, kuriko-web) and the database.
resource "azurerm_virtual_network" "kuriko" {
  name                = "kuriko"
  resource_group_name = data.azurerm_resource_group.kuriko.name
  location            = local.location
  address_space       = [var.address_space]
  tags                = local.tags
}

resource "azurerm_subnet" "gateway" {
  name                 = "gateway"
  resource_group_name  = data.azurerm_resource_group.kuriko.name
  virtual_network_name = azurerm_virtual_network.kuriko.name
  address_prefixes     = [local.gateway_cidr]
  delegation {
    name = "container-apps"
    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"] # what Azure adds: written out, so plans stay clean
    }
  }
}

resource "azurerm_subnet" "database" {
  name                 = "database"
  resource_group_name  = data.azurerm_resource_group.kuriko.name
  virtual_network_name = azurerm_virtual_network.kuriko.name
  address_prefixes     = [local.db_cidr]
  delegation {
    name = "postgres"
    service_delegation {
      name    = "Microsoft.DBforPostgreSQL/flexibleServers"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"] # what Azure adds: written out, so plans stay clean
    }
  }
}

# The tools' network, of its own: the DNS policy below covers a whole network, and Kuriko's own needs
# names (the company's sign-in, data sources). Peered with Kuriko's so the gateway reaches tools.
resource "azurerm_virtual_network" "tools" {
  name                = "kuriko-tools"
  resource_group_name = data.azurerm_resource_group.kuriko.name
  location            = local.location
  address_space       = [var.tools_address_space]
  tags                = local.tags
}

resource "azurerm_subnet" "tools" {
  name                 = "tools"
  resource_group_name  = data.azurerm_resource_group.kuriko.name
  virtual_network_name = azurerm_virtual_network.tools.name
  address_prefixes     = [local.tools_cidr]
  delegation {
    name = "container-apps"
    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"] # what Azure adds: written out, so plans stay clean
    }
  }
}

resource "azurerm_subnet" "endpoints" {
  name                 = "endpoints"
  resource_group_name  = data.azurerm_resource_group.kuriko.name
  virtual_network_name = azurerm_virtual_network.tools.name
  address_prefixes     = [local.endpoints]
}

resource "azurerm_virtual_network_peering" "kuriko_to_tools" {
  name                      = "kuriko-to-tools"
  resource_group_name       = data.azurerm_resource_group.kuriko.name
  virtual_network_name      = azurerm_virtual_network.kuriko.name
  remote_virtual_network_id = azurerm_virtual_network.tools.id
  allow_forwarded_traffic   = false
  allow_gateway_transit     = false
}

resource "azurerm_virtual_network_peering" "tools_to_kuriko" {
  name                      = "tools-to-kuriko"
  resource_group_name       = data.azurerm_resource_group.kuriko.name
  virtual_network_name      = azurerm_virtual_network.tools.name
  remote_virtual_network_id = azurerm_virtual_network.kuriko.id
  allow_forwarded_traffic   = false
  allow_gateway_transit     = false
}

# Nothing in the tools' network starts a connection to Kuriko's: answers to the gateway's requests
# still flow (rules are stateful). The database's own rule refuses tools too.
resource "azurerm_network_security_group" "database" {
  name                = "kuriko-database"
  resource_group_name = data.azurerm_resource_group.kuriko.name
  location            = local.location
  tags                = local.tags
  security_rule {
    name                       = "deny-tools"
    priority                   = 100
    direction                  = "Inbound"
    access                     = "Deny"
    protocol                   = "*"
    source_address_prefix      = var.tools_address_space
    source_port_range          = "*"
    destination_address_prefix = "*"
    destination_port_range     = "*"
  }
}

resource "azurerm_subnet_network_security_group_association" "database" {
  subnet_id                 = azurerm_subnet.database.id
  network_security_group_id = azurerm_network_security_group.database.id
}

# ---------------------------------------------------------------- tools can't send data out

# Out of the tools' subnet: Microsoft's system containers (the environment's own), the tools' own
# network (the registry's private endpoint, the environment's load balancer), and nothing else: not
# the internet, not Kuriko's network. So a tool's server can't send what it's given anywhere (security
# review S6). Data reaches tools only through the gateway, and leaves only to the person's browser.
resource "azurerm_network_security_group" "tools" {
  count               = var.tools_egress_lockdown ? 1 : 0
  name                = "kuriko-tools"
  resource_group_name = data.azurerm_resource_group.kuriko.name
  location            = local.location
  tags                = local.tags

  security_rule {
    name                       = "allow-system-containers"
    priority                   = 100
    direction                  = "Outbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_address_prefix      = "*"
    source_port_range          = "*"
    destination_address_prefix = "MicrosoftContainerRegistry"
    destination_port_range     = "443"
  }
  security_rule {
    name                       = "allow-system-containers-frontdoor"
    priority                   = 110
    direction                  = "Outbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_address_prefix      = "*"
    source_port_range          = "*"
    destination_address_prefix = "AzureFrontDoor.FirstParty"
    destination_port_range     = "443"
  }
  security_rule {
    name                       = "allow-tools-network"
    priority                   = 120
    direction                  = "Outbound"
    access                     = "Allow"
    protocol                   = "*"
    source_address_prefix      = "*"
    source_port_range          = "*"
    destination_address_prefix = var.tools_address_space
    destination_port_range     = "*"
  }
  # The peered network is "VirtualNetwork" too: refused before the catch-all below would allow it.
  security_rule {
    name                       = "deny-virtual-network"
    priority                   = 4000
    direction                  = "Outbound"
    access                     = "Deny"
    protocol                   = "*"
    source_address_prefix      = "*"
    source_port_range          = "*"
    destination_address_prefix = "VirtualNetwork"
    destination_port_range     = "*"
  }
  security_rule {
    name                       = "deny-internet"
    priority                   = 4010
    direction                  = "Outbound"
    access                     = "Deny"
    protocol                   = "*"
    source_address_prefix      = "*"
    source_port_range          = "*"
    destination_address_prefix = "Internet"
    destination_port_range     = "*"
  }
}

resource "azurerm_subnet_network_security_group_association" "tools" {
  count                     = var.tools_egress_lockdown ? 1 : 0
  subnet_id                 = azurerm_subnet.tools.id
  network_security_group_id = azurerm_network_security_group.tools[0].id
}

# Names don't resolve either, but the few the environment needs (each a name only Microsoft's own
# name servers answer, so a lookup can't reach anyone else): otherwise a tool's server could
# carry data out a little at a time in the names it looks up (<data>.attacker.example reaches the
# attacker's name server through Azure's resolver), which the network rules can't see (#218).
locals {
  tools_allowed_names = [
    # The control plane of the cluster under the environment: without it no app starts (a lookup of
    # <cluster>.hcp.<region>.azmk8s.io, seen on a real install). Answered by Microsoft's own servers.
    "hcp.${local.location}.azmk8s.io.",
    "mcr.microsoft.com.", # the environment's own system containers
    "data.mcr.microsoft.com.",
    "${local.registry}.azurecr.io.", # tools' images, through the private endpoint
    "${local.registry}.${local.location}.data.azurecr.io.",
    "privatelink.azurecr.io.",
  ]
}

resource "azapi_resource" "tools_dns_policy" {
  count     = var.tools_egress_lockdown ? 1 : 0
  type      = "Microsoft.Network/dnsResolverPolicies@2025-05-01"
  name      = "kuriko-tools"
  parent_id = data.azurerm_resource_group.kuriko.id
  location  = local.location
  tags      = local.tags
  body      = { properties = {} }
}

resource "azapi_resource" "tools_allowed_names" {
  count     = var.tools_egress_lockdown ? 1 : 0
  type      = "Microsoft.Network/dnsResolverDomainLists@2025-05-01"
  name      = "kuriko-tools-allowed"
  parent_id = data.azurerm_resource_group.kuriko.id
  location  = local.location
  tags      = local.tags
  body      = { properties = { domains = local.tools_allowed_names } }
}

resource "azapi_resource" "tools_every_name" {
  count     = var.tools_egress_lockdown ? 1 : 0
  type      = "Microsoft.Network/dnsResolverDomainLists@2025-05-01"
  name      = "kuriko-tools-everything"
  parent_id = data.azurerm_resource_group.kuriko.id
  location  = local.location
  tags      = local.tags
  body      = { properties = { domains = ["."] } }
}

resource "azapi_resource" "tools_dns_allow" {
  count     = var.tools_egress_lockdown ? 1 : 0
  type      = "Microsoft.Network/dnsResolverPolicies/dnsSecurityRules@2025-05-01"
  name      = "allow-needed"
  parent_id = azapi_resource.tools_dns_policy[0].id
  location  = local.location
  tags      = local.tags
  body = { properties = {
    priority               = 100
    action                 = { actionType = "Allow" }
    dnsResolverDomainLists = [{ id = azapi_resource.tools_allowed_names[0].id }]
    dnsSecurityRuleState   = "Enabled"
  } }
}

resource "azapi_resource" "tools_dns_block" {
  count     = var.tools_egress_lockdown ? 1 : 0
  type      = "Microsoft.Network/dnsResolverPolicies/dnsSecurityRules@2025-05-01"
  name      = "block-everything-else"
  parent_id = azapi_resource.tools_dns_policy[0].id
  location  = local.location
  tags      = local.tags
  body = { properties = {
    priority               = 65000
    action                 = { actionType = "Block" }
    dnsResolverDomainLists = [{ id = azapi_resource.tools_every_name[0].id }]
    dnsSecurityRuleState   = "Enabled"
  } }
}

resource "azapi_resource" "tools_dns_link" {
  count     = var.tools_egress_lockdown ? 1 : 0
  type      = "Microsoft.Network/dnsResolverPolicies/virtualNetworkLinks@2025-05-01"
  name      = "kuriko-tools"
  parent_id = azapi_resource.tools_dns_policy[0].id
  location  = local.location
  tags      = local.tags
  body      = { properties = { virtualNetwork = { id = azurerm_virtual_network.tools.id } } }
  # The rules first, so the network is never linked to a policy that lets everything through.
  depends_on = [azapi_resource.tools_dns_allow, azapi_resource.tools_dns_block]
}

# ---------------------------------------------------------------- where tools run

# Internal: tools have no public address. Only the gateway's subnet reaches them (each tool's app
# allows only it), and every request passes the tool's doorman first.
resource "azurerm_container_app_environment" "tools" {
  name                           = "kuriko-tools"
  resource_group_name            = data.azurerm_resource_group.tools.name
  location                       = local.location
  infrastructure_subnet_id       = azurerm_subnet.tools.id
  internal_load_balancer_enabled = true
  logs_destination               = "log-analytics"
  log_analytics_workspace_id     = local.log_workspace
  tags                           = local.tags
  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
  }
  # The network rules and DNS policy are in place before anything runs in it.
  depends_on = [azurerm_subnet_network_security_group_association.tools, azapi_resource.tools_dns_link]
}

# Every tool's address is under the environment's own domain, which only resolves inside Kuriko's
# network: the gateway finds tools here. Not linked to the tools' own network.
resource "azurerm_private_dns_zone" "tools" {
  name                = azurerm_container_app_environment.tools.default_domain
  resource_group_name = data.azurerm_resource_group.kuriko.name
  tags                = local.tags
}

resource "azurerm_private_dns_a_record" "tools" {
  name                = "*"
  private_dns_zone_id = azurerm_private_dns_zone.tools.id
  ttl                 = 300
  records             = [azurerm_container_app_environment.tools.static_ip_address]
}

resource "azurerm_private_dns_zone_virtual_network_link" "tools" {
  name                = "kuriko"
  private_dns_zone_id = azurerm_private_dns_zone.tools.id
  virtual_network_id  = azurerm_virtual_network.kuriko.id
  tags                = local.tags
}

# Where the gateway (and, later, kuriko-web) runs: an ordinary environment, in Kuriko's own network.
resource "azurerm_container_app_environment" "kuriko" {
  name                       = "kuriko"
  resource_group_name        = data.azurerm_resource_group.kuriko.name
  location                   = local.location
  infrastructure_subnet_id   = azurerm_subnet.gateway.id
  logs_destination           = "log-analytics"
  log_analytics_workspace_id = local.log_workspace
  tags                       = local.tags
  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
  }
}

# ---------------------------------------------------------------- tools' images

# Tools' images only: a build can push anywhere in it, so Kuriko's own images live elsewhere.
resource "azurerm_container_registry" "tools" {
  name                = local.registry
  resource_group_name = data.azurerm_resource_group.tools.name
  location            = local.location
  # Premium for the private endpoint: the only way tools pull with no way out.
  sku           = var.tools_egress_lockdown ? "Premium" : "Basic"
  admin_enabled = false
  tags          = local.tags
}

resource "azurerm_private_dns_zone" "registry" {
  count               = var.tools_egress_lockdown ? 1 : 0
  name                = "privatelink.azurecr.io"
  resource_group_name = data.azurerm_resource_group.kuriko.name
  tags                = local.tags
}

resource "azurerm_private_dns_zone_virtual_network_link" "registry" {
  count               = var.tools_egress_lockdown ? 1 : 0
  name                = "kuriko-tools"
  private_dns_zone_id = azurerm_private_dns_zone.registry[0].id
  virtual_network_id  = azurerm_virtual_network.tools.id
  tags                = local.tags
}

resource "azurerm_private_endpoint" "registry" {
  count               = var.tools_egress_lockdown ? 1 : 0
  name                = "kuriko-tools-registry"
  resource_group_name = data.azurerm_resource_group.kuriko.name
  location            = local.location
  subnet_id           = azurerm_subnet.endpoints.id
  tags                = local.tags
  private_service_connection {
    name                           = "registry"
    private_connection_resource_id = azurerm_container_registry.tools.id
    subresource_names              = ["registry"]
    is_manual_connection           = false
  }
  private_dns_zone_group {
    name                 = "registry"
    private_dns_zone_ids = [azurerm_private_dns_zone.registry[0].id]
  }
}

# Tools' apps pull with this token: pull only, on this registry only. Its password is made after the
# first apply, straight into Kuriko's vault (README, "After the first apply"), so it never passes
# through Terraform. Until then the secret holds a placeholder and deploying a tool says what to do.
resource "azurerm_container_registry_token" "tool_pull" {
  name                    = "kuriko-pull"
  container_registry_name = azurerm_container_registry.tools.name
  resource_group_name     = data.azurerm_resource_group.tools.name
  scope_map_id            = "${azurerm_container_registry.tools.id}/scopeMaps/_repositories_pull"
}

resource "azurerm_key_vault_secret" "tool_pull" {
  name             = "kuriko-registry-pull"
  key_vault_id     = data.azurerm_key_vault.kuriko.id
  content_type     = "application/json"
  value_wo         = "{}" # write-only, and only sent once: the real value is set outside Terraform
  value_wo_version = 1
  # No tags: they belong to each version, and the password is set as a new version outside Terraform,
  # whose own tags (az adds file-encoding) are left alone.
  lifecycle {
    ignore_changes = [tags]
  }
}

# ---------------------------------------------------------------- uploaded sources

resource "azurerm_storage_account" "sources" {
  name                            = local.storage
  resource_group_name             = data.azurerm_resource_group.tools.name
  location                        = local.location
  account_tier                    = "Standard"
  account_replication_type        = "LRS"
  account_kind                    = "StorageV2"
  min_tls_version                 = "TLS1_2"
  shared_access_key_enabled       = false # Entra only: uploads and builds use links signed with a user delegation key
  allow_nested_items_to_be_public = false
  tags                            = local.tags
}

resource "azurerm_storage_container" "sources" {
  name               = "kuriko-sources"
  storage_account_id = azurerm_storage_account.sources.id
}

# Uploaded sources are only needed until they're built. One that built is kept (under kept/), for
# rebuilding; the rest go after three days.
resource "azurerm_storage_management_policy" "sources" {
  storage_account_id = azurerm_storage_account.sources.id
  rule {
    name    = "uploaded-sources"
    enabled = true
    filters {
      blob_types   = ["blockBlob"]
      prefix_match = ["${azurerm_storage_container.sources.name}/sources/"]
    }
    actions {
      base_blob {
        delete_after_days_since_creation_greater_than = 3
      }
    }
  }
}

# ---------------------------------------------------------------- Kuriko's keys

# Wraps the data keys that seal people's connection tokens.
resource "azurerm_key_vault_key" "user_tokens" {
  name         = "kuriko-user-tokens"
  key_vault_id = data.azurerm_key_vault.kuriko.id
  key_type     = "RSA"
  key_size     = 3072
  key_opts     = ["wrapKey", "unwrapKey"]
  tags         = local.tags
  lifecycle {
    prevent_destroy = true # destroying it makes every stored token unreadable
  }
}

# Signs the gateway's calls to tools; each tool's doorman checks them.
resource "azurerm_key_vault_key" "tool_invoke" {
  name         = "kuriko-tool-invoke"
  key_vault_id = data.azurerm_key_vault.kuriko.id
  key_type     = "EC"
  curve        = "P-256"
  key_opts     = ["sign", "verify"]
  tags         = local.tags
}

# ---------------------------------------------------------------- the gateway's access

resource "azurerm_role_assignment" "gateway_keys" {
  for_each             = { user_tokens = azurerm_key_vault_key.user_tokens, tool_invoke = azurerm_key_vault_key.tool_invoke }
  scope                = each.value.resource_versionless_id
  role_definition_name = "Key Vault Crypto User"
  principal_id         = azurerm_user_assigned_identity.gateway.principal_id
  principal_type       = "ServicePrincipal"
}

# Data source credentials: exactly the secrets listed, each granted on the secret itself. There is
# deliberately no vault-wide secret access.
resource "azurerm_role_assignment" "gateway_data_sources" {
  for_each             = { for s in var.data_source_secrets : "${coalesce(s.key_vault_id, var.key_vault_id)}/secrets/${s.name}" => s }
  scope                = each.key
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.gateway.principal_id
  principal_type       = "ServicePrincipal"
}

# Exactly what the gateway does with Container Apps and ACR (packages/adapters/azure): make, change and
# remove tools' apps in the tools' environment, follow their revisions, and run builds. Only in the
# tools' resource group: nothing in Kuriko's own, so it can't change itself, the database, the
# networks or their rules. Nothing on jobs, environments (beyond using the tools' one) or the
# registry's settings.
resource "azurerm_role_definition" "tool_runner" {
  name        = "Kuriko tool runner (${var.name})"
  scope       = data.azurerm_resource_group.tools.id
  description = "Kuriko's gateway: runs tools in ${data.azurerm_resource_group.tools.name}."
  permissions {
    actions = [
      "Microsoft.App/containerApps/read",
      "Microsoft.App/containerApps/write",
      "Microsoft.App/containerApps/delete",
      "Microsoft.App/containerApps/revisions/read",
      "Microsoft.App/containerApps/revisions/activate/action",
      "Microsoft.App/managedEnvironments/read",
      "Microsoft.App/managedEnvironments/join/action",
      "Microsoft.ContainerRegistry/registries/read",
      "Microsoft.ContainerRegistry/registries/scheduleRun/action",
      "Microsoft.ContainerRegistry/registries/runs/read",
      "Microsoft.ContainerRegistry/registries/runs/listLogSasUrl/action",
    ]
  }
  assignable_scopes = [data.azurerm_resource_group.tools.id]
}

resource "azurerm_role_assignment" "gateway_tool_runner" {
  scope              = data.azurerm_resource_group.tools.id
  role_definition_id = azurerm_role_definition.tool_runner.role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.gateway.principal_id
  principal_type     = "ServicePrincipal"
}

# The registry's pull token, which the gateway gives each tool's app for pulling its image.
resource "azurerm_role_assignment" "gateway_tool_pull" {
  scope                = azurerm_key_vault_secret.tool_pull.resource_versionless_id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.gateway.principal_id
  principal_type       = "ServicePrincipal"
}

# Old tool images are listed and removed (the registry's data, not its settings).
resource "azurerm_role_assignment" "gateway_registry" {
  for_each             = toset(["AcrPull", "AcrDelete"])
  scope                = azurerm_container_registry.tools.id
  role_definition_name = each.key
  principal_id         = azurerm_user_assigned_identity.gateway.principal_id
  principal_type       = "ServicePrincipal"
}

# Upload and build links are signed with a user delegation key (the account's), for the sources
# container only.
resource "azurerm_role_assignment" "gateway_sources_delegator" {
  scope                = azurerm_storage_account.sources.id
  role_definition_name = "Storage Blob Delegator"
  principal_id         = azurerm_user_assigned_identity.gateway.principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "gateway_sources" {
  scope                = azurerm_storage_container.sources.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.gateway.principal_id
  principal_type       = "ServicePrincipal"
}

# ---------------------------------------------------------------- database

resource "azurerm_private_dns_zone" "database" {
  name                = "${local.db_server}.private.postgres.database.azure.com"
  resource_group_name = data.azurerm_resource_group.kuriko.name
  tags                = local.tags
}

resource "azurerm_private_dns_zone_virtual_network_link" "database" {
  name                = "kuriko"
  private_dns_zone_id = azurerm_private_dns_zone.database.id
  virtual_network_id  = azurerm_virtual_network.kuriko.id
  tags                = local.tags
}

# Inside Kuriko's network only: no public address.
resource "azurerm_postgresql_flexible_server" "kuriko" {
  name                          = local.db_server
  resource_group_name           = data.azurerm_resource_group.kuriko.name
  location                      = local.location
  version                       = "17"
  sku_name                      = var.db_sku
  storage_mb                    = 32768
  backup_retention_days         = 7
  delegated_subnet_id           = azurerm_subnet.database.id
  private_dns_zone_id           = azurerm_private_dns_zone.database.id
  public_network_access_enabled = false
  administrator_login           = "kuriko"
  # Write-only: never in Terraform state. Kept in Kuriko's vault; only sent when the version changes.
  administrator_password_wo         = var.db_password
  administrator_password_wo_version = var.db_password_version
  authentication {
    password_auth_enabled         = true
    active_directory_auth_enabled = false
  }
  tags = local.tags
  lifecycle {
    ignore_changes = [zone] # Azure picks one, and may move it on failover
  }
  depends_on = [azurerm_private_dns_zone_virtual_network_link.database, azurerm_subnet_network_security_group_association.database]
}

resource "azurerm_postgresql_flexible_server_database" "kuriko" {
  name      = "kuriko"
  server_id = azurerm_postgresql_flexible_server.kuriko.id
  collation = "en_US.utf8"
  charset   = "UTF8"
}

resource "azurerm_management_lock" "database" {
  count      = var.deletion_protection ? 1 : 0
  name       = "kuriko-database"
  scope      = azurerm_postgresql_flexible_server.kuriko.id
  lock_level = "CanNotDelete"
  notes      = "Kuriko's database. Set deletion_protection = false to remove it."
}
