# Kuriko's images, in this install's own registry (ECR): the apps never pull from outside the account.
# Each apply that changes the release copies its images from Kuriko's registry with a CodeBuild run,
# which reads the access key from Secrets Manager itself, so the key never passes through Terraform.
# Terraform starts the run and waits for it, which is why applying needs the aws CLI.

locals {
  images = toset(["gateway", "web", "web-migrate"])
  copy   = var.release.copy
  image  = { for name in local.images : name => "${aws_ecr_repository.kuriko[name].repository_url}:${var.release.version}" }
  # The migrate task runs migrate_version during an upgrade (README), else the apps' version.
  migrate_version = coalesce(var.release.migrate_version, var.release.version)
}

resource "aws_ecr_repository" "kuriko" {
  for_each             = local.images
  name                 = "${var.prefix}/${each.key}"
  image_tag_mutability = "MUTABLE" # a copy run again (or a development push) replaces a tag
  force_delete         = !var.deletion_protection
  encryption_configuration {
    encryption_type = "AES256"
  }
  image_scanning_configuration {
    scan_on_push = true
  }
  tags = local.tags
}

resource "aws_ecr_lifecycle_policy" "kuriko" {
  for_each   = local.images
  repository = aws_ecr_repository.kuriko[each.key].name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the last 10 releases"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 10 }
      action       = { type = "expire" }
    }]
  })
}

data "aws_secretsmanager_secret" "release_token" {
  count = local.copy ? 1 : 0
  name  = var.release.token_secret_name
}

resource "aws_cloudwatch_log_group" "copy" {
  count             = local.copy ? 1 : 0
  name              = "/${var.prefix}/image-copy"
  retention_in_days = 30
  tags              = local.tags
}

resource "aws_iam_role" "copy" {
  count = local.copy ? 1 : 0
  name  = "${var.prefix}-image-copy"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "codebuild.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = local.account } }
    }]
  })
  tags = local.tags
}

resource "aws_iam_role_policy" "copy" {
  count = local.copy ? 1 : 0
  role  = aws_iam_role.copy[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "ReleaseToken", Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = data.aws_secretsmanager_secret.release_token[0].arn },
      { Sid = "SignIn", Effect = "Allow", Action = "ecr:GetAuthorizationToken", Resource = "*" },
      {
        Sid      = "PushKurikoImages"
        Effect   = "Allow"
        Action   = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload", "ecr:PutImage"]
        Resource = [for r in aws_ecr_repository.kuriko : r.arn]
      },
      { Sid = "Log", Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.copy[0].arn}:*" },
    ]
  })
}

resource "aws_codebuild_project" "copy" {
  count         = local.copy ? 1 : 0
  name          = "${var.prefix}-image-copy"
  description   = "Copies a Kuriko release's images into this install's registry"
  service_role  = aws_iam_role.copy[0].arn
  build_timeout = 30
  tags          = local.tags

  artifacts {
    type = "NO_ARTIFACTS"
  }
  environment {
    type            = "LINUX_CONTAINER"
    compute_type    = "BUILD_GENERAL1_SMALL"
    image           = "aws/codebuild/amazonlinux-x86_64-standard:5.0"
    privileged_mode = true # docker, to copy the images
    environment_variable {
      name  = "RELEASE_TOKEN"
      type  = "SECRETS_MANAGER"
      value = data.aws_secretsmanager_secret.release_token[0].arn
    }
  }
  logs_config {
    cloudwatch_logs {
      group_name = aws_cloudwatch_log_group.copy[0].name
    }
  }
  source {
    type = "NO_SOURCE"
    # Which images and tags come from the run's settings (below), so the project doesn't change with each release.
    buildspec = <<-YAML
      version: 0.2
      phases:
        build:
          commands:
            - echo "$RELEASE_TOKEN" | docker login "$FROM_REGISTRY" -u "$FROM_USER" --password-stdin
            - aws ecr get-login-password | docker login "$TO_REGISTRY" -u AWS --password-stdin
            - |
              set -eu
              for pair in $COPIES; do
                name=$${pair%%=*}; tag=$${pair#*=}
                echo "copying $name:$tag"
                docker buildx imagetools create --tag "$TO_REGISTRY/$TO_PREFIX/$name:$tag" "$FROM_REGISTRY/$FROM_REPOSITORY/$name:$tag"
              done
    YAML
  }
}

# Runs the copy whenever the release changes, and waits for it: the apps can't start without their images.
resource "terraform_data" "copy" {
  count            = local.copy ? 1 : 0
  triggers_replace = [var.release.registry, var.release.repository, var.release.version, local.migrate_version, aws_codebuild_project.copy[0].name]

  provisioner "local-exec" {
    interpreter = ["bash", "-c"]
    command     = file("${path.module}/scripts/copy-images.sh")
    environment = {
      REGION    = local.region
      PROJECT   = aws_codebuild_project.copy[0].name
      LOG_GROUP = aws_cloudwatch_log_group.copy[0].name
      OVERRIDES = jsonencode([
        { name = "FROM_REGISTRY", value = var.release.registry, type = "PLAINTEXT" },
        { name = "FROM_REPOSITORY", value = var.release.repository, type = "PLAINTEXT" },
        { name = "FROM_USER", value = var.release.username, type = "PLAINTEXT" },
        { name = "TO_REGISTRY", value = split("/", aws_ecr_repository.kuriko["web"].repository_url)[0], type = "PLAINTEXT" },
        { name = "TO_PREFIX", value = var.prefix, type = "PLAINTEXT" },
        { name = "COPIES", value = join(" ", ["gateway=${var.release.version}", "web=${var.release.version}", "web-migrate=${local.migrate_version}"]), type = "PLAINTEXT" },
      ])
    }
  }
  depends_on = [aws_iam_role_policy.copy]
}
