# @kuriko/adapter-azure

Work in progress on `feature/azure` (#89). It isn't a `CloudAdapter` yet, so `KURIKO_CLOUD=azure` isn't supported.

| Interface | Azure | Notes |
| --- | --- | --- |
| `Secrets` | Key Vault secrets, read-only | A ref is the secret's URL, `https://<vault>.vault.azure.net/secrets/<name>[/<version>]`. Kuriko's own secrets are in its own vault. A data source's secret can be in any vault the install was set up with (`dataSourceVaults`), so a team doesn't have to copy a secret it already keeps. Refs anywhere else are refused before a token is fetched. |
| `Keys` | Envelope encryption: AES-256-GCM locally, with the data key wrapped by an RSA key in Key Vault (RSA-OAEP-256) | Key Vault keys take no additional authenticated data, so the context is GCM's AAD instead: a ciphertext only opens with its own context. Each ciphertext records which key version wrapped it, so it still opens after the key rotates. Nothing in a ciphertext is used as an address. |
| `Builder` | ACR Tasks quick runs, with sources in Blob Storage | The upload link is a user-delegation SAS that can create one blob, once (`sp=c`): it can't replace or read it. Each build reads its source through its own one-hour read link to that blob. Builds run on Microsoft's build machines and push to a registry that holds tools' images only, since a quick run can push anywhere in its registry. A build gets no identity and can't see the registry's login (checked against real Azure). Kept sources are copied to `kept/`, outside the `sources/` cleanup rule. Images are listed and deleted through the registry's own API, with a token scoped to the tool's repository. |
| `Runtime` | Container Apps, one app per tool, in an internal environment | Follows `GcpRuntime`: every deploy is a revision with 0% traffic and a label (its preview address), promote pins all traffic to one revision, rollback to the one before, and a placeholder holds the address until the first publish. Traffic is always pinned to named revisions. See "Only Kuriko reaches a tool" below. |
| `ToolAddresses` | | Next, on `feature/azure`. |

## Only Kuriko reaches a tool, and a tool reaches nothing

- **Tools aren't on the internet.** Their Container Apps environment is internal: it has a private address in Kuriko's virtual network and no public one. The gateway runs in its own subnet of that network.
- **Each tool's app accepts only the gateway's subnet** (Container Apps IP restrictions).
- **Every request passes Kuriko's doorman first** (`packages/doorman`), a second container in each tool's app that receives all its traffic. It lets a request through only with a token the gateway signed for that app, then strips the token and passes the request to the tool on localhost. Container Apps routes calls between apps in one environment past IP restrictions (`http://<app>/` reached another tool, checked for real), so the doorman is what stops one tool calling another. The gateway signs tokens with an EC P-256 key in Kuriko's Key Vault, which never leaves it; each doorman is given the key's public versions when its tool is deployed.
- **Tools have no identity.** They pull their images with a pull-only registry token kept as an app secret that no container is given.
- **No way out (when egress lockdown is on, the default).** A network security group on the tools' subnet denies outbound internet, allowing only Microsoft's container registry and Front Door endpoints that Container Apps' own system containers need. Images come from the tools' registry through a private endpoint, which needs ACR **Premium**: without one, pulls need `Storage.<region>` opened, and a tool could write to any storage account in the region.

What's left:
- **DNS lookups still leave.** The environment needs Azure's resolver (168.63.129.16), and Microsoft says not to block it. It also resolves public names, so a tool could leak small amounts of data in the names it looks up. A DNS security policy on the network that answers only Azure's and Kuriko's private names would close this; not done yet.
- **Rotating the invoke key means redeploying tools**: a doorman knows the key versions that existed when it was deployed. Don't turn on automatic rotation for that key.

ACR Tasks can't unpack an archive with extended attribute headers, which macOS `tar` writes unless given `--no-xattrs`. It reports that as "failed to download context", so the builder's failed log adds a hint.

Tokens come from Container Apps' managed identity endpoint (`IDENTITY_ENDPOINT`, `IDENTITY_HEADER`, and `AZURE_CLIENT_ID` for a user-assigned identity). Without the endpoint they come from the signed-in `az` account. It calls Key Vault's REST API directly, without Microsoft's SDK, to keep the gateway image small.

## Against a real Key Vault

The offline tests run with `npm test`, against a fake Key Vault that wraps with real RSA keys. The real check (secrets and keys only; the full contract comes with the rest of the adapter) needs a throwaway vault with these fixtures (once), made as an account signed in with `az login`:

```bash
G=kuriko-kv-test; L=uksouth; V=kuriko-kv-$RANDOM
az group create -n $G -l $L
az keyvault create -n $V -g $G -l $L --enable-rbac-authorization true
az role assignment create --assignee "$(az ad signed-in-user show --query id -o tsv)" --role "Key Vault Administrator" \
  --scope "$(az keyvault show -n $V --query id -o tsv)"
az keyvault key create --vault-name $V -n kuriko-user-tokens --kty RSA --size 3072 --ops wrapKey unwrapKey
az keyvault secret set --vault-name $V -n kuriko-contract-secret --value contract-secret-value
```

Then `KURIKO_AZURE_TEST_VAULT=https://$V.vault.azure.net npm run test:azure`. It rotates the key once each run. Afterwards, `az group delete -n $G` and `az keyvault purge -n $V`: Azure keeps a deleted vault for up to 90 days otherwise.

## Against a real registry and storage account

The builder's real check runs every builder guarantee in the adapter contract. It needs a throwaway storage account (shared keys off, as an install has it), a container, a Basic registry, and Storage Blob Data Contributor for whoever runs it:

```bash
S=$(az account show --query id -o tsv); G=kuriko-builder-test; L=uksouth; N=kurikobt$RANDOM
az provider register -n Microsoft.Storage --wait; az provider register -n Microsoft.ContainerRegistry --wait
az group create -n $G -l $L
az storage account create -n $N -g $G -l $L --sku Standard_LRS --kind StorageV2 \
  --allow-shared-key-access false --allow-blob-public-access false --min-tls-version TLS1_2
az acr create -n $N -g $G --sku Basic
az role assignment create --assignee "$(az ad signed-in-user show --query id -o tsv)" --role "Storage Blob Data Contributor" \
  --scope "$(az storage account show -n $N -g $G --query id -o tsv)"
az storage container create --account-name $N -n kuriko-sources --auth-mode login
```

Then `KURIKO_AZURE_TEST_BUILDER=$S/$G/$N/$N/kuriko-sources npm run test:azure` (about five minutes: it runs real builds). ACR Tasks doesn't run on free-trial subscriptions. Afterwards, `az group delete -n $G`.

## Against a real network (runtime)

Tools have no public address, so the runtime's real check runs inside the network as a Container Apps Job in the gateway's subnet, with a user-assigned identity standing in for the gateway's. It runs every runtime guarantee in the adapter contract, plus one tool calling another by every route. The fixtures (about 30 minutes to create, mostly the two environments):

1. A virtual network with three subnets: `gateway` and `tools` (each /27, delegated to `Microsoft.App/environments`) and `endpoints`.
2. An internal Container Apps environment (`--internal-only true`, workload profiles) in `tools`, and an ordinary one in `gateway`. A private DNS zone named after the tools environment's default domain, with `*` pointing at its static IP, linked to the network.
3. A network security group on `tools`, outbound: allow `MicrosoftContainerRegistry` and `AzureFrontDoor.FirstParty` on 443, allow `VirtualNetwork`, deny `Internet`.
4. An ACR Premium registry with a private endpoint in `endpoints` (private DNS zone `privatelink.azurecr.io`, linked), and a pull-only token: `az acr token create -r <registry> -n kuriko-pull --scope-map _repositories_pull`.
5. A Key Vault (RBAC) with an EC P-256 key `kuriko-tool-invoke` (`--ops sign verify`), and the builder's storage account and container (see above).
6. A user-assigned identity with Contributor on the resource group, Key Vault Crypto User on the vault and Storage Blob Data Contributor on the storage account.
7. The doorman image built into the registry (`az acr build -t kuriko/doorman:test -f packages/doorman/Dockerfile` from a folder holding `packages/doorman/src`, `LICENSE` and `NOTICE`), and a test-runner image holding `packages/adapters/{core,azure}` and `packages/doorman`, with `node_modules/@kuriko/*` linked to them.
8. A manual Container Apps Job in the gateway environment, running the test runner as that identity (`AZURE_CLIENT_ID`), with `KURIKO_AZURE_TEST_RUNTIME` set from a secret to `{"subscription", "resourceGroup", "location", "environment", "gatewaySubnet", "registryName", "doormanImage", "pullUser", "pullPassword", "vault", "invokeKey", "storageAccount", "sourcesContainer"}`.

Then `az containerapp job start`, and read its logs while it runs (without Log Analytics they go when it ends). Afterwards, delete the resource group and purge the vault.
