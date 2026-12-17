output "gateway_policy_arn" {
  description = "Attach to the gateway's role: everything it may do with tools, and the tokens key."
  value       = aws_iam_policy.gateway.arn
}

output "gateway_settings" {
  description = "The gateway's KURIKO_AWS_* settings for the tools' side (see the adapter's README, \"Settings\")."
  value = merge({
    KURIKO_AWS_REGION          = local.region
    KURIKO_AWS_ACCOUNT         = local.account
    KURIKO_AWS_PREFIX          = var.prefix
    KURIKO_AWS_BUCKET          = aws_s3_bucket.tools.bucket
    KURIKO_AWS_BUILD_PROJECT   = aws_codebuild_project.builds.name
    KURIKO_AWS_TOOLS_ROLE      = aws_iam_role.tools.arn
    KURIKO_AWS_TOOLS_LOG_GROUP = aws_cloudwatch_log_group.this["tools"].name
    KURIKO_AWS_KMS_KEY         = aws_kms_key.user_tokens.arn
  }, var.egress_lockdown ? { KURIKO_AWS_EGRESS_CONNECTOR = aws_lambdacore_network_connector.tools[0].latest_version_arn } : {})
}

output "bucket" {
  description = "The tools' bucket, for EventBridge's rules on uploads."
  value       = aws_s3_bucket.tools.bucket
}

output "build_project" {
  description = "Kuriko's CodeBuild project, for EventBridge's rules on finished builds."
  value       = aws_codebuild_project.builds.name
}
