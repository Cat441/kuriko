#!/usr/bin/env bash
# Plan or apply policy.yaml with az and jq alone, by hand or in a pipeline.
#
#   SUBSCRIPTION=... RESOURCE_GROUP=... ./policy.sh plan  [policy.yaml]
#   SUBSCRIPTION=... RESOURCE_GROUP=... ./policy.sh apply <plan hash> [policy.yaml]
#
# The work happens inside your install, in its kuriko-migrate job. This starts one run of it, waits,
# prints the run's logs and exits non-zero if it failed. plan changes nothing; apply refuses if the
# install changed since the plan that printed the hash. The file is kept in the run's arguments, which
# anyone who can see the job can read, so never put a credential in it (it only names secrets).
#
# A run is started through the Container Apps API, not `az containerapp job start --args`: that
# replaces the job's whole container for the run, its settings and secrets included.
set -euo pipefail
: "${SUBSCRIPTION:?set SUBSCRIPTION to the subscription id}" "${RESOURCE_GROUP:?set RESOURCE_GROUP to Kuriko's resource group (the module's resource_group_name)}"
usage="usage: policy.sh plan [policy.yaml] | apply <plan hash> [policy.yaml]"
case "${1:-}" in
  plan) mode="plan" file="${2:-policy.yaml}" hash="" ;;
  apply) mode="apply" file="${3:-policy.yaml}" hash="${2:?$usage}" ;;
  *) echo "$usage" >&2; exit 2 ;;
esac
payload="$(gzip -9nc "$file" | base64 | tr -d '\n')"
arm="https://management.azure.com/subscriptions/$SUBSCRIPTION/resourceGroups/$RESOURCE_GROUP/providers/Microsoft.App"
api="api-version=2025-01-01"

# The job's own container (image, settings, secret references), with this run's command added.
job="$(az rest --method get --url "$arm/jobs/kuriko-migrate?$api")"
body="$(jq -c --arg mode "$mode" --arg payload "$payload" --arg hash "$hash" \
  '{containers: [.properties.template.containers[0] + {command: ["node"], args: (["scripts/policy.ts", $mode, $payload] + (if $hash == "" then [] else [$hash] end))}]}' <<<"$job")"
run="$(az rest --method post --url "$arm/jobs/kuriko-migrate/start?$api" --body "$body" --query name -o tsv)"
echo "Run $run" >&2

status() { az rest --method get --url "$arm/jobs/kuriko-migrate/executions/$run?$api" --query properties.status -o tsv; }
while :; do
  case "$(status)" in Succeeded | Failed | Stopped | Degraded) break ;; esac
  sleep 10
done
st="$(status)"

# Logs reach Log Analytics a minute or two after the run; wait until they stop arriving.
env_id="$(jq -r .properties.environmentId <<<"$job")"
workspace="$(az rest --method get --url "https://management.azure.com$env_id?$api" --query properties.appLogsConfiguration.logAnalyticsConfiguration.customerId -o tsv)"
query="ContainerAppConsoleLogs_CL | where ContainerGroupName_s startswith '$run' | order by _timestamp_d asc | project Log_s"
logs="" seen=-1
for _ in $(seq 40); do
  logs="$(az monitor log-analytics query -w "$workspace" --analytics-query "$query" -o json | jq -r '.[].Log_s')"
  count="$(printf '%s' "$logs" | grep -c . || true)"
  [ "$count" -gt 0 ] && [ "$count" -eq "$seen" ] && break
  seen="$count"
  sleep 15
done
printf '%s\n' "$logs" | sed '/^$/d'
if [ "$st" != Succeeded ]; then echo "policy $mode failed (run $run: $st)" >&2; exit 1; fi
