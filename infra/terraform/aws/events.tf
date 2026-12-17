# Deploy events (packages/adapters/aws/src/events.ts): EventBridge tells the gateway when an upload lands
# in the tools' bucket or one of its builds finishes, so a deploy moves on at once. An event only says
# which deploy to look at again; the gateway reads what happened from S3 and CodeBuild itself.
#
# The API destination sends a key the gateway also reads from Secrets Manager (kuriko-events-key). AWS's
# connection keeps its own copy and takes it only as a plain value, so the key is in Terraform's state:
# treat the state as secret (as you should anyway), and rotate by replacing random_password.events_key.

resource "aws_s3_bucket_notification" "tools" {
  bucket      = module.tools.bucket
  eventbridge = true
}

resource "random_password" "events_key" {
  length  = 48
  special = false
}

resource "aws_secretsmanager_secret" "events_key" {
  name                    = "kuriko-events-key"
  description             = "Kuriko: the key EventBridge sends the gateway with deploy events"
  recovery_window_in_days = var.deletion_protection ? 30 : 0
  tags                    = local.tags
}

resource "aws_secretsmanager_secret_version" "events_key" {
  secret_id     = aws_secretsmanager_secret.events_key.id
  secret_string = random_password.events_key.result
}

resource "aws_cloudwatch_event_connection" "gateway" {
  name               = "${var.prefix}-gateway"
  description        = "Kuriko's gateway, with the events key"
  authorization_type = "API_KEY"
  auth_parameters {
    api_key {
      key   = "Authorization"
      value = "Bearer ${random_password.events_key.result}"
    }
  }
}

resource "aws_cloudwatch_event_api_destination" "gateway" {
  name                             = "${var.prefix}-gateway"
  description                      = "Kuriko's gateway: deploy events"
  invocation_endpoint              = "${local.gateway_url}/hooks/aws"
  http_method                      = "POST"
  invocation_rate_limit_per_second = 50
  connection_arn                   = aws_cloudwatch_event_connection.gateway.arn
}

resource "aws_cloudwatch_event_rule" "deploys" {
  for_each = {
    uploads = {
      description = "A tool's source landed in Kuriko's tools bucket"
      pattern = {
        source        = ["aws.s3"]
        "detail-type" = ["Object Created"]
        detail        = { bucket = { name = [module.tools.bucket] }, object = { key = [{ prefix = "sources/" }] } }
      }
    }
    builds = {
      description = "One of Kuriko's tool builds finished"
      pattern = {
        source        = ["aws.codebuild"]
        "detail-type" = ["CodeBuild Build State Change"]
        detail        = { "project-name" = [module.tools.build_project], "build-status" = ["SUCCEEDED", "FAILED", "FAULT", "STOPPED", "TIMED_OUT"] }
      }
    }
  }
  name          = "${var.prefix}-${each.key}"
  description   = each.value.description
  event_pattern = jsonencode(each.value.pattern)
  tags          = local.tags
}

resource "aws_iam_role" "events" {
  name = "${var.prefix}-deploy-events"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = local.account } }
    }]
  })
  tags = local.tags
}

resource "aws_iam_role_policy" "events" {
  role = aws_iam_role.events.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Sid = "CallTheGateway", Effect = "Allow", Action = "events:InvokeApiDestination", Resource = aws_cloudwatch_event_api_destination.gateway.arn }]
  })
}

resource "aws_cloudwatch_event_target" "deploys" {
  for_each = aws_cloudwatch_event_rule.deploys
  rule     = each.value.name
  arn      = aws_cloudwatch_event_api_destination.gateway.arn
  role_arn = aws_iam_role.events.arn
  retry_policy {
    maximum_event_age_in_seconds = 900
    maximum_retry_attempts       = 10
  }
}
