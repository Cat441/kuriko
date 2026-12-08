# @kuriko/adapter-azure

Work in progress on `feature/azure` (#89). It isn't a `CloudAdapter` yet, so `KURIKO_CLOUD=azure` isn't supported.

| Interface | Azure | Notes |
| --- | --- | --- |
| `Secrets` | Key Vault secrets, read-only | A ref is the secret's URL, `https://<vault>.vault.azure.net/secrets/<name>[/<version>]`. Kuriko's own secrets are in its own vault. A data source's secret can be in any vault the install was set up with (`dataSourceVaults`), so a team doesn't have to copy a secret it already keeps. Refs anywhere else are refused before a token is fetched. |
| `Keys` | Envelope encryption: AES-256-GCM locally, with the data key wrapped by an RSA key in Key Vault (RSA-OAEP-256) | Key Vault keys take no additional authenticated data, so the context is GCM's AAD instead: a ciphertext only opens with its own context. Each ciphertext records which key version wrapped it, so it still opens after the key rotates. Nothing in a ciphertext is used as an address. |
| `Builder` | ACR Tasks quick runs, with sources in Blob Storage | The upload link is a user-delegation SAS that can create one blob, once (`sp=c`): it can't replace or read it. Each build reads its source through its own one-hour read link to that blob. Builds run on Microsoft's build machines and push to a registry that holds tools' images only, since a quick run can push anywhere in its registry. A build gets no identity and can't see the registry's login (checked against real Azure). Kept sources are copied to `kept/`, outside the `sources/` cleanup rule. Images are listed and deleted through the registry's own API, with a token scoped to the tool's repository. |
| `Runtime`, `ToolAddresses` | Container Apps | Next, on `feature/azure`. |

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
