output "web_url" {
  description = "Where people sign in."
  value       = local.web_url
}

output "mcp_url" {
  description = "What people add to Claude as a connector."
  value       = local.mcp_url
}

output "idp_redirect_uri" {
  description = "The redirect URI to register in your identity provider's app for Kuriko."
  value       = "${local.web_url}/api/auth/sso/callback/idp"
}

output "image_repository" {
  description = "Kuriko's images in this install (<image_repository>/gateway, /web, /web-migrate)."
  value       = split("/", aws_ecr_repository.kuriko["web"].repository_url)[0]
}

output "migrate_command" {
  description = "Runs the migrate task: after the first apply, and after each that changes the release (README)."
  value = join(" ", [
    "aws ecs run-task --region ${local.region} --cluster ${aws_ecs_cluster.kuriko.name}",
    "--task-definition ${aws_ecs_task_definition.apps["migrate"].arn} --launch-type FARGATE",
    "--network-configuration 'awsvpcConfiguration={subnets=[${join(",", aws_subnet.private[*].id)}],securityGroups=[${aws_security_group.apps.id}],assignPublicIp=DISABLED}'",
    "--query 'tasks[0].taskArn' --output text",
  ])
}

output "migrate_log_group" {
  description = "The migrate task's log."
  value       = aws_cloudwatch_log_group.apps["migrate"].name
}

output "dns_records" {
  description = "The names to point at CloudFront, if you manage DNS yourself (an alias, or a CNAME)."
  value = {
    (var.domains.web)        = aws_cloudfront_distribution.kuriko["web"].domain_name
    (var.domains.gateway)    = aws_cloudfront_distribution.kuriko["gateway"].domain_name
    "*.${var.domains.tools}" = aws_cloudfront_distribution.kuriko["gateway"].domain_name
  }
}

output "gateway_role" {
  description = "The gateway's role. A data source secret in another account or region needs its own policy to let this read it."
  value       = aws_iam_role.gateway.arn
}
