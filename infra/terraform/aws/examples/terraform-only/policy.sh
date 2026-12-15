#!/usr/bin/env bash
# Plan or apply policy.yaml with the aws CLI and jq alone, by hand or in a pipeline.
#
#   PREFIX=kuriko ./policy.sh plan  [policy.yaml]
#   PREFIX=kuriko ./policy.sh apply <plan hash> [policy.yaml]
#
# The work happens inside your install, in its migrate task. This starts one run of it, waits, prints
# the run's log and exits non-zero if it failed. plan changes nothing; apply refuses if the install
# changed since the plan that printed the hash, and records who started it as CloudTrail saw it (an
# apply waits up to twenty minutes for CloudTrail to catch up, usually five). The file is kept in the
# run's command, which anyone who can see the task or CloudTrail can read, so never put a credential
# in it (it only names secrets). AWS_REGION, or the CLI's own region, says which region.
set -euo pipefail
: "${PREFIX:?set PREFIX to the prefix given to the module (kuriko by default)}"
usage="usage: policy.sh plan [policy.yaml] | apply <plan hash> [policy.yaml]"
case "${1:-}" in
  plan) mode="plan" file="${2:-policy.yaml}" hash="" ;;
  apply) mode="apply" file="${3:-policy.yaml}" hash="${2:?$usage}" ;;
  *) echo "$usage" >&2; exit 2 ;;
esac
payload="$(gzip -9nc "$file" | base64 | tr -d '\n')"

# The migrate task's latest definition, and the network its apps run in (the web app's service's).
def="$(aws ecs describe-task-definition --task-definition "$PREFIX-migrate" --query taskDefinition.taskDefinitionArn --output text)"
network="$(aws ecs describe-services --cluster "$PREFIX" --services web --query 'services[0].networkConfiguration' --output json)"
overrides="$(jq -nc --arg mode "$mode" --arg payload "$payload" --arg hash "$hash" \
  '{containerOverrides: [{name: "migrate", command: (["node", "scripts/policy.ts", $mode, $payload] + (if $hash == "" then [] else [$hash] end))}]}')"
# ECS takes at most 8,192 characters of overrides: about 30 KB of YAML, gzipped.
if [ "${#overrides}" -gt 8192 ]; then echo "policy.yaml is too big to pass to the migrate task (${#overrides} of 8,192 characters, gzipped and base64)." >&2; exit 1; fi

task="$(aws ecs run-task --cluster "$PREFIX" --task-definition "$def" --launch-type FARGATE \
  --network-configuration "$network" --overrides "$overrides" --query 'tasks[0].taskArn' --output text)"
echo "Run $task" >&2
# ECS's own waiter gives up after ten minutes; an apply can wait twenty for CloudTrail.
until [ "$(aws ecs describe-tasks --cluster "$PREFIX" --tasks "$task" --query 'tasks[0].lastStatus' --output text)" = STOPPED ]; do sleep 15; done
code="$(aws ecs describe-tasks --cluster "$PREFIX" --tasks "$task" --query 'tasks[0].containers[0].exitCode' --output text)"

# Its log: the task definition's group, stream migrate/migrate/<task id>.
group="$(aws ecs describe-task-definition --task-definition "$def" --query 'taskDefinition.containerDefinitions[0].logConfiguration.options."awslogs-group"' --output text)"
aws logs get-log-events --log-group-name "$group" --log-stream-name "migrate/migrate/${task##*/}" --start-from-head \
  --query 'events[].message' --output json | jq -r '.[]'
if [ "$code" != 0 ]; then echo "policy $mode failed (task ${task##*/}: exit $code)" >&2; exit 1; fi
