# Kuriko on Azure (Terraform)

**Not a whole install yet.** This module makes the foundations Kuriko runs on in Azure: the networks, the place tools run, their registry and uploaded sources, Kuriko's keys, the gateway's identity and what it may do, and the database. Kuriko's own apps (the gateway, the web app, the migrate job) and the release images come next, in this module, with a complete guide like [GCP's](../gcp/README.md). Until then it's for trying the Azure adapter against a real install.

It's written to be applied the way you apply the rest of your infrastructure: added to your repo, reviewed in a pull request, applied by your pipeline. Nothing secret goes in its settings or in Terraform state.

## What it makes, and why

| | |
| --- | --- |
| **Two virtual networks, peered** | Kuriko's own (the gateway's subnet, the database's) and the tools' own. The tools' network gets a DNS policy, which covers a whole network, and Kuriko's own needs to look names up (your sign-in, your data sources). |
| **Tools can't send anything out** (`tools_egress_lockdown`, on by default) | Out of the tools' subnet, only Microsoft's system containers and the tools' own network: not the internet, not Kuriko's network. Names don't resolve either, except the few the environment needs, so a tool can't carry data out in the names it looks up. Images are pulled through a private endpoint, which needs a Premium registry (about $50 a month more). Off: a Basic registry, and a tool's server can send whatever it's given anywhere on the internet, which breaks the rule that data leaves only to the person's browser. Leave it on unless you've decided that's acceptable. |
| **The tools' Container Apps environment** | Internal: tools have no public address. Their addresses resolve only inside Kuriko's network. |
| **The gateway's environment** | Where the gateway will run, in Kuriko's own network. |
| **The tools' registry and uploaded sources** | Tools' images only (Kuriko's own live elsewhere, so a build can't replace them). Uploaded sources go after three days, unless they built. |
| **Kuriko's keys**, in your vault | `kuriko-user-tokens` (RSA, seals people's connection tokens) and `kuriko-tool-invoke` (EC P-256, signs the gateway's calls to tools; each tool's doorman checks them). |
| **The gateway's identity**, and exactly what it may do | Use those two keys; read the registry's pull token and each data source secret you list (one by one, never the whole vault); make, change and remove tools' apps and build their images in the tools' resource group, through a role that allows nothing else. It has nothing in Kuriko's own resource group, so it can't change itself, the database or the networks. |
| **The database** | Azure Database for PostgreSQL, inside Kuriko's network only. The administrator's password is write-only: never in state. Locked against deletion (`deletion_protection`). |

Tools themselves have no identity at all. Their images are pulled with a pull-only registry token, which the gateway hands the platform and never a container. An identity would have been simpler, but Container Apps needs sign-in traffic out of the tools' network to use one, and that's a way out for data (tried on a real install).

## Before the first apply

**You'll need:**

- A subscription, with the resource providers registered: `Microsoft.App`, `Microsoft.Network`, `Microsoft.ContainerRegistry`, `Microsoft.KeyVault`, `Microsoft.ManagedIdentity`, `Microsoft.Storage`, `Microsoft.DBforPostgreSQL`.
- **Two resource groups**: one for Kuriko itself and one for tools only. The gateway can change things in the tools' group, so nothing else should go in it.
- **A Key Vault** using Azure RBAC permissions, with purge protection on (losing `kuriko-user-tokens` makes every stored token unreadable).
- Whoever applies (a person or your pipeline's identity) needs, on those groups, to create resources and assign roles (Owner, or Contributor and Role Based Access Control Administrator), and to create a custom role there; and **Key Vault Crypto Officer** and **Key Vault Secrets Officer** on the vault.
- Terraform 1.11 or newer.

**The database password.** Make it straight into the vault, so it's never typed or printed:

```bash
openssl rand -base64 32 | tr -d '\n' | az keyvault secret set --vault-name $VAULT -n kuriko-db-password --file /dev/stdin -o none
```

Your pipeline passes it to each apply as an ephemeral variable, read from the vault in the same step:

```bash
export TF_VAR_db_password="$(az keyvault secret show --vault-name $VAULT -n kuriko-db-password --query value -o tsv)"
```

## The module

```hcl
module "kuriko" {
  source = "github.com/UseKuriko/kuriko//infra/terraform/azure?ref=<release>"

  subscription_id           = "<subscription id>"
  name                      = "acme" # short: names the registry, storage account and database server
  resource_group_name       = "kuriko"
  tools_resource_group_name = "kuriko-tools"
  key_vault_id              = "<the vault's resource id>"
  db_password               = var.db_password # ephemeral: never reaches state or the plan

  data_source_secrets = [] # the secrets your policy.yaml names for data sources
}
```

The networks default to `10.40.0.0/22` (Kuriko's) and `10.41.0.0/22` (tools'): set `address_space` and `tools_address_space` if those overlap networks you peer with. `log_analytics_workspace_id` sends Kuriko's and tools' logs to a workspace you already have; without it, logs are only streamed live.

## After the first apply

Give the registry's pull token a password, straight into the vault. Terraform made the token, and the secret with a placeholder; it never sees the password:

```bash
az acr token credential generate -r <registry> -n kuriko-pull --password1 --query "passwords[0].value" -o tsv \
  | jq -Rj '{username: "kuriko-pull", password: .}' \
  | az keyvault secret set --vault-name $VAULT -n kuriko-registry-pull --content-type application/json --file /dev/stdin -o none
```

`terraform output tool_pull_token` gives the registry, token, secret and vault names. Until this is done, deploying a tool fails, saying the secret isn't a pull token. Run it once: a new password replaces the old one, and tools' apps already deployed hold the old one.

`terraform output gateway_settings` is the gateway's Azure settings. The gateway's own app, which will use them, comes with the next part of this module.
