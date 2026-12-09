#!/usr/bin/env bash
# Plan or apply policy.yaml with gcloud alone, by hand or in a pipeline. Needs Kuriko 0.18.0 or newer.
#
#   PROJECT=... REGION=... ./policy.sh plan  [policy.yaml]
#   PROJECT=... REGION=... ./policy.sh apply <plan hash> [policy.yaml]
#
# The work happens inside your install, in its kuriko-migrate job. This starts one run of it, waits,
# prints the run's logs and exits non-zero if it failed. plan changes nothing; apply refuses if the
# install changed since the plan that printed the hash. The file is kept in the run's arguments, which
# anyone who can see the job can read, so never put a credential in it (it only names secrets).
set -euo pipefail
: "${PROJECT:?set PROJECT to the Google Cloud project}" "${REGION:?set REGION to the region of the Kuriko module}"
usage="usage: policy.sh plan [policy.yaml] | apply <plan hash> [policy.yaml]"
case "${1:-}" in
  plan) args="plan" file="${2:-policy.yaml}" hash="" ;;
  apply) args="apply" file="${3:-policy.yaml}" hash="${2:?$usage}" ;;
  *) echo "$usage" >&2; exit 2 ;;
esac
payload="$(gzip -9nc "$file" | base64 | tr -d '\n')"
where=(--project="$PROJECT" --region="$REGION")

run="$(gcloud run jobs execute kuriko-migrate "${where[@]}" --async --format='value(metadata.name)' \
  --args="scripts/policy.ts,$args,$payload${hash:+,$hash}")"
echo "Run $run" >&2
describe() { gcloud run jobs executions describe "$run" "${where[@]}" --format="value($1)"; }
until [ -n "$(describe status.completionTime)" ]; do sleep 5; done

# Logs arrive a little after the run ends; the container's exit line is the last of them.
for _ in $(seq 24); do
  logs="$(gcloud logging read "resource.type=\"cloud_run_job\" AND labels.\"run.googleapis.com/execution_name\"=\"$run\"" \
    --project="$PROJECT" --freshness=1h --order=asc --format='value(textPayload)')"
  case "$logs" in *"Container called exit("*) break ;; esac
  sleep 5
done
printf '%s\n' "$logs" | sed -e '/^$/d' -e '/Container called exit(/d'
case "$logs" in
  *"Container called exit(0)"*) ;;
  *) echo "policy $args failed (run $run)" >&2; exit 1 ;;
esac
