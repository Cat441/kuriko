# Kuriko on Azure (Terraform)

This module installs Kuriko into your own Azure subscription: the web app people sign in to, the gateway Claude connects to, the migrate job, the database, and everywhere tools run. It's written to be applied the way you apply the rest of your infrastructure: added to your repo, reviewed in a pull request, applied by your pipeline. Nothing secret goes in its settings or in Terraform state.

A few things can't be Terraform, because they need a person (making the access key, creating the sign-in app) or because their values must never pass through Terraform (passwords, the access key). They're the steps under "Before the first apply", done once.

## What it makes, and why

| | |
| --- | --- |
| **Two virtual networks, peered** | Kuriko's own (the gateway's subnet, the database's) and the tools' own. The tools' network gets a DNS policy, which covers a whole network, and Kuriko's own needs to look names up (your sign-in, your data sources). |
| **Tools can't send anything out** (`tools_egress_lockdown`, on by default) | Out of the tools' subnet, only Microsoft's system containers and the tools' own network: not the internet, not Kuriko's network. Names don't resolve either, except the few the environment needs, so a tool can't carry data out in the names it looks up. Images are pulled through a private endpoint, which needs a Premium registry (about $50 a month more). Off: a Basic registry, and a tool's server can send whatever it's given anywhere on the internet, which breaks the rule that data leaves only to the person's browser. Leave it on unless you've decided that's acceptable. |
| **The tools' Container Apps environment** | Internal: tools have no public address. Their addresses resolve only inside Kuriko's network. |
| **Kuriko's environment** | Where the web app, gateway and migrate job run, in Kuriko's own network. |
| **The tools' registry and uploaded sources** | Tools' images only (Kuriko's own live elsewhere, so a build can't replace them). Uploaded sources go after three days, unless they built. |
| **Kuriko's keys**, in your vault | `kuriko-user-tokens` (RSA, seals people's connection tokens) and `kuriko-tool-invoke` (EC P-256, signs the gateway's calls to tools; each tool's doorman checks them). |
| **The gateway's identity**, and exactly what it may do | Use those two keys; read the registry's pull token and each data source secret you list (one by one, never the whole vault); make, change and remove tools' apps and build their images in the tools' resource group, through a role that allows nothing else. It has nothing in Kuriko's own resource group, so it can't change itself, the database or the networks. |
| **Kuriko's apps** | The web app (`kuriko-web`) and the gateway (`kuriko-gateway`), each with its own identity reading only its own secrets, and the migrate job (`kuriko-migrate`), the only one with the database owner's sign-in. |
| **Kuriko's own registry** | Kuriko's released images, copied in from Kuriko's registry with your access key. Only this Terraform writes to it. |
| **Tool addresses** | Each tool's own web address is a label on the gateway's app (`tool_address_count`). Upgrading the gateway moves every label to the new version in the same apply, without a request lost (tried on a real install). |
| **Logs** | A Log Analytics workspace (`kuriko-logs`, 30 days), unless you give `log_analytics_workspace_id`. |
| **The database** | Azure Database for PostgreSQL, inside Kuriko's network only. The administrator's password is write-only: never in state. Locked against deletion (`deletion_protection`). |

Tools themselves have no identity at all. Their images are pulled with a pull-only registry token, which the gateway hands the platform and never a container. An identity would have been simpler, but Container Apps needs sign-in traffic out of the tools' network to use one, and that's a way out for data (tried on a real install).

## Before the first apply

**You'll need:**

- A subscription, with the resource providers registered: `Microsoft.App`, `Microsoft.Network`, `Microsoft.ContainerRegistry`, `Microsoft.KeyVault`, `Microsoft.ManagedIdentity`, `Microsoft.Storage`, `Microsoft.DBforPostgreSQL`, `Microsoft.OperationalInsights`.
- **Two resource groups**: one for Kuriko itself and one for tools only. The gateway can change things in the tools' group, so nothing else should go in it.
- **A Key Vault** using Azure RBAC permissions, with purge protection on (losing `kuriko-user-tokens` makes every stored token unreadable).
- Whoever applies (a person or your pipeline's identity) needs, on those groups, to create resources and assign roles (Owner, or Contributor and Role Based Access Control Administrator), and to create a custom role there; on the subscription, to create one custom role and assign it (see "Who started a policy apply" below); and **Key Vault Crypto Officer** and **Key Vault Secrets Officer** on the vault.
- Terraform 1.11 or newer, the Azure CLI, and Node 22.18 or newer for the `kuriko` commands. Use the same Kuriko release for the commands, the module and the images.

```bash
export SUBSCRIPTION=<subscription id>
export VAULT=<vault name>
export KURIKO=<release, e.g. 0.19.0>
```

### 1. Kuriko's own secrets

```bash
npx kuriko@$KURIKO secrets --cloud azure --subscription $SUBSCRIPTION --vault $VAULT --db-server <name>-kuriko
```

This makes the database sign-ins and the auth secret in the vault, and prints the line that gives Terraform the database password. It never replaces a secret that exists, so it's safe to run again. `--db-server` is the module's `db_server_name` (by default `<name>-kuriko`): the secrets name it.

### 2. The access key

Kuriko's images come from Kuriko's registry, with a free access key, one per install. Making one opens your browser to sign in; it prints the key once. Put it in the vault:

```bash
npx kuriko@$KURIKO keys create my-company-prod
printf '%s' 'kuriko_...' | az keyvault secret set --vault-name $VAULT -n kuriko-release-token --file /dev/stdin -o none
```

Each apply reads it from the vault for the copy and nothing else: it's never in state or the plan.

### 3. The sign-in app

In Entra ID, register an app (**App registrations**, **New registration**, single tenant). Then:

1. Under **Authentication**, add a **Web** platform with this redirect URI. Terraform prints it as `idp_redirect_uri` after the first apply; until then, leave it and come back:
   `https://kuriko-web.<environment domain>/api/auth/sso/callback/idp`
2. Under **Token configuration**, add the groups claim (security groups) and the optional `email` claim for the ID token. People sign in by the email Entra sends, so each person needs one in Entra.
3. Make a client secret and store it straight in the vault, keeping the application (client) ID for the module:

```bash
az ad app credential reset --id <application id> --display-name kuriko --query password -o tsv \
  | tr -d '\n' | az keyvault secret set --vault-name $VAULT -n kuriko-idp-client-secret --file /dev/stdin -o none
```

Entra sends groups as their object IDs, so `policy.yaml` names groups by object ID.

## The module

```hcl
module "kuriko" {
  source = "github.com/UseKuriko/kuriko//infra/terraform/azure?ref=v<release>"

  subscription_id           = "<subscription id>"
  name                      = "acme" # short: names the registries, storage account and database server
  resource_group_name       = "kuriko"
  tools_resource_group_name = "kuriko-tools"
  key_vault_id              = "<the vault's resource id>"
  db_password               = var.db_password # ephemeral: never reaches state or the plan

  release = { version = "<release>" } # the same release as ?ref= above
  idp = {
    issuer    = "https://login.microsoftonline.com/<tenant id>/v2.0"
    client_id = "<application id>"
    domain    = "acme.com" # the email domain(s) people sign in with
  }

  tool_address_count  = 200 # how many tools the install can hold at once
  data_source_secrets = []  # the secrets your policy.yaml names for data sources
}
```

Give Terraform the database password with the line step 1 printed. It's read from the vault and sent to the database once; your pipeline runs the same line in the step before `terraform apply`:

```bash
export TF_VAR_db_password="$(az keyvault secret show --vault-name $VAULT --name kuriko-database-url --query value -o tsv | sed -E 's|^postgres://[^:]+:([A-Za-z0-9]+)@.*|\1|')"
terraform init && terraform apply
```

The networks default to `10.40.0.0/22` (Kuriko's) and `10.41.0.0/22` (tools'): set `address_space` and `tools_address_space` if those overlap networks you peer with.

## After the first apply

**The tools' pull token.** Give the tools' registry token a password, straight into the vault. Terraform made the token, and the secret with a placeholder; it never sees the password:

```bash
az acr token credential generate -r <registry> -n kuriko-pull --password1 --query "passwords[0].value" -o tsv \
  | jq -Rj '{username: "kuriko-pull", password: .}' \
  | az keyvault secret set --vault-name $VAULT -n kuriko-registry-pull --content-type application/json --file /dev/stdin -o none
```

`terraform output tool_pull_token` gives the registry, token, secret and vault names. Until this is done, deploying a tool fails, saying the secret isn't a pull token. Run it once: a new password replaces the old one, and tools' apps already deployed hold the old one.

**The database.** Start the migrate job, which makes the database ready and the web app's and gateway's own database sign-ins:

```bash
az containerapp job start -n kuriko-migrate -g <resource group>
```

Then add `idp_redirect_uri` to the sign-in app (step 3), open `web_url` and sign in.

**Who started a policy apply.** Policy plan and apply run in the migrate job, and the audit log names who started the run as Azure's Activity Log recorded it, never a name the caller gives. Azure only lets the Activity Log be read for a whole subscription, so the module gives the migrate job one custom role there with that one permission: who did what to which resource, never data. A policy apply waits a minute or two for the log to catch up.

Running the migrate job with other arguments (policy plan and apply) needs care: `az containerapp job start --command/--args` replaces the job's whole container for that run, settings and secrets included, so the run can't reach the database. Start it through the API with the job's own container and the arguments added. The guide for this, and for upgrading, is still to come.
