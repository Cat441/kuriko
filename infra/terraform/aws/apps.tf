# Kuriko's own apps on ECS Fargate, in the private subnets: the web app, the gateway, and the migrate
# task (run by hand after each apply that changes the release: README). Each has its own execution role,
# which ECS uses to pull the app's image and hand it its secrets at start: only that app's.

resource "aws_ecs_cluster" "kuriko" {
  name = var.prefix
  setting {
    name  = "containerInsights"
    value = "disabled" # costs extra; turn on in the console if you want it
  }
  tags = local.tags
}

resource "aws_cloudwatch_log_group" "apps" {
  for_each          = toset(["web", "gateway", "migrate"])
  name              = "/${var.prefix}/${each.key}"
  retention_in_days = 90
  tags              = local.tags
}

# ---------------------------------------------------------------- settings

locals {
  # The daily usage report (docs/telemetry.md): only for installs running Kuriko's released images.
  report_env = var.release.report_id == null || !var.release.copy ? {} : {
    KURIKO_REPORT_URL = "https://${var.release.registry}/api/usage"
    KURIKO_REPORT_ID  = var.release.report_id
  }
  web_env = {
    KURIKO_VERSION             = var.release.version
    BETTER_AUTH_URL            = local.web_url
    KURIKO_IDP_PROVIDER_ID     = "idp"
    KURIKO_IDP_DOMAIN          = var.idp.domain
    KURIKO_IDP_ISSUER          = var.idp.issuer
    KURIKO_IDP_CLIENT_ID       = var.idp.client_id
    KURIKO_IDP_GROUPS_CLAIM    = var.idp.groups_claim
    KURIKO_IDP_TRUSTED_ORIGINS = join(",", var.idp.trusted_origins)
    # Groups come with the sign-in. Google Workspace's (looked up instead) need a Google identity,
    # which Kuriko on AWS doesn't have: apps/web/src/lib/cloud.ts.
    KURIKO_IDP_GROUPS_SOURCE = "token"
    KURIKO_GATEWAY_RESOURCE  = local.mcp_url
    KURIKO_CLOUD             = "aws"
  }
  # Environment variable => which of Kuriko's secrets.
  web_secrets = {
    DATABASE_URL             = "web_database_url" # its own role (packages/db/src/roles.ts), never the owner's
    BETTER_AUTH_SECRET       = "auth_secret"
    KURIKO_IDP_CLIENT_SECRET = "idp_client_secret"
  }
  migrate_secrets = merge(local.web_secrets, {
    DATABASE_URL                = "database_url" # the owner's: the task migrates and owns the schema
    KURIKO_WEB_DATABASE_URL     = "web_database_url"
    KURIKO_GATEWAY_DATABASE_URL = "gateway_database_url"
  })
  gateway_secrets = {
    DATABASE_URL = "gateway_database_url"
  }

  # Data sources' secrets, by full ARN (what policy.yaml names).
  data_source_secret_arns = [for s in data.aws_secretsmanager_secret.data_sources : s.arn]

  gateway_env = merge(module.tools.gateway_settings, local.report_env, {
    KURIKO_AWS_EVENTS_KEY_SECRET = aws_secretsmanager_secret.events_key.name
    KURIKO_AWS_TOOLS_DOMAIN      = var.domains.tools
    KURIKO_VERSION               = var.release.version
    PUBLIC_URL                   = local.gateway_url
    OIDC_ISSUER                  = local.issuer
    OIDC_AUDIENCE                = local.mcp_url
    OIDC_GROUPS_CLAIM            = var.idp.groups_claim
    OIDC_REQUIRE_TYP             = "at+jwt"
    KURIKO_EMAIL_DOMAINS         = var.idp.domain # only the company's own accounts
    KURIKO_CLOUD                 = "aws"
    KURIKO_WEB_URL               = local.web_url
    }, length(local.data_source_secret_arns) == 0 ? {} : {
    KURIKO_AWS_DATA_SOURCE_SECRETS = join(",", local.data_source_secret_arns)
  })

  apps = {
    web = {
      image   = local.image["web"]
      port    = 3000
      health  = "/api/auth/ok"
      env     = merge(local.web_env, local.report_env)
      secrets = local.web_secrets
    }
    gateway = {
      image   = local.image["gateway"]
      port    = 3939
      health  = "/healthz"
      env     = local.gateway_env
      secrets = local.gateway_secrets
    }
    migrate = {
      image  = "${aws_ecr_repository.kuriko["web-migrate"].repository_url}:${local.migrate_version}"
      port   = null
      health = null
      env = merge(local.web_env, {
        # Policy apply: which account and region (who started it, from CloudTrail; secrets named by name).
        KURIKO_AWS_REGION  = local.region
        KURIKO_AWS_ACCOUNT = local.account
        # As data_source_secrets gives them (names, or ARNs elsewhere), to check policy.yaml's against.
        KURIKO_DATA_SOURCE_SECRETS = jsonencode(var.data_source_secrets)
      })
      secrets = local.migrate_secrets
    }
  }
  repository_of = { web = "web", gateway = "gateway", migrate = "web-migrate" }
}

# ---------------------------------------------------------------- roles

locals {
  ecs_trust = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = local.account } }
    }]
  })
}

# What ECS does for each app before it starts: pull its image, read its secrets, send its logs.
resource "aws_iam_role" "start" {
  for_each           = local.apps
  name               = "${var.prefix}-${each.key}-start"
  assume_role_policy = local.ecs_trust
  tags               = local.tags
}

resource "aws_iam_role_policy" "start" {
  for_each = local.apps
  role     = aws_iam_role.start[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "SignIn", Effect = "Allow", Action = "ecr:GetAuthorizationToken", Resource = "*" },
      {
        Sid      = "PullItsImage"
        Effect   = "Allow"
        Action   = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
        Resource = aws_ecr_repository.kuriko[local.repository_of[each.key]].arn
      },
      {
        Sid      = "ItsSecrets"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = distinct([for s in values(each.value.secrets) : data.aws_secretsmanager_secret.kuriko[s].arn])
      },
      { Sid = "Log", Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.apps[each.key].arn}:*" },
    ]
  })
}

# What the migrate task runs as: only reading CloudTrail's event history, to know who started a policy
# apply (packages/adapters/aws/src/job-run.ts). AWS can't narrow LookupEvents to a resource: it reads
# who did what across the account and region (never data, nor secrets).
resource "aws_iam_role" "migrate" {
  name               = "${var.prefix}-migrate"
  assume_role_policy = local.ecs_trust
  tags               = local.tags
}

resource "aws_iam_role_policy" "migrate" {
  role = aws_iam_role.migrate.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Sid = "WhoStartedThisRun", Effect = "Allow", Action = "cloudtrail:LookupEvents", Resource = "*" }]
  })
}

# What the gateway runs as: the only one of Kuriko's apps that reads credentials.
resource "aws_iam_role" "gateway" {
  name               = "${var.prefix}-gateway"
  assume_role_policy = local.ecs_trust
  tags               = local.tags
}

resource "aws_iam_role_policy_attachment" "gateway_tools" {
  role       = aws_iam_role.gateway.name
  policy_arn = module.tools.gateway_policy_arn
}

resource "aws_iam_role_policy" "gateway_secrets" {
  role = aws_iam_role.gateway.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid      = "EventsKeyAndDataSources"
      Effect   = "Allow"
      Action   = "secretsmanager:GetSecretValue"
      Resource = concat([aws_secretsmanager_secret.events_key.arn], local.data_source_secret_arns)
    }]
  })
}

# ---------------------------------------------------------------- tasks

resource "aws_ecs_task_definition" "apps" {
  for_each                 = local.apps
  family                   = "${var.prefix}-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.start[each.key].arn
  task_role_arn            = lookup({ gateway = aws_iam_role.gateway.arn, migrate = aws_iam_role.migrate.arn }, each.key, null)
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64" # Kuriko's images are linux/amd64
  }
  container_definitions = jsonencode([{
    name         = each.key
    image        = each.value.image
    essential    = true
    portMappings = each.value.port == null ? [] : [{ containerPort = each.value.port, protocol = "tcp" }]
    environment  = [for k, v in each.value.env : { name = k, value = v }]
    secrets      = [for k, v in each.value.secrets : { name = k, valueFrom = data.aws_secretsmanager_secret.kuriko[v].arn }]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.apps[each.key].name
        awslogs-region        = local.region
        awslogs-stream-prefix = each.key
      }
    }
  }])
  tags       = local.tags
  depends_on = [terraform_data.copy]
}

resource "aws_ecs_service" "apps" {
  for_each                          = { for k, v in local.apps : k => v if v.port != null }
  name                              = each.key
  cluster                           = aws_ecs_cluster.kuriko.id
  task_definition                   = aws_ecs_task_definition.apps[each.key].arn
  desired_count                     = var.app_count
  launch_type                       = "FARGATE"
  health_check_grace_period_seconds = 60
  propagate_tags                    = "SERVICE"
  tags                              = local.tags

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.apps.id]
    assign_public_ip = false
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.apps[each.key].arn
    container_name   = each.key
    container_port   = each.value.port
  }
  depends_on = [aws_lb_listener_rule.apps, aws_iam_role_policy.start]
}
