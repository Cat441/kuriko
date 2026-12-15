# Where tools are built and run on AWS, and exactly what the gateway may do there. The install's own
# module (infra/terraform/aws) uses this; it's also what the AWS adapter's real tests run against.
#
#   - The tools' bucket: uploaded sources (gone after 3 days), kept sources, and built zips.
#   - CodeBuild: Kuriko's build project, whose role reads sources and writes zips, nothing else.
#   - The tools' role: what every tool runs as. It may only write the tools' logs, since Lambda puts a
#     role's credentials where a tool's code can read them.
#   - With egress_lockdown: the tools' own network, with no way out and no name lookups, and the
#     network connector every tool runs through.
#   - The KMS key that seals people's tokens.
#   - gateway_policy: what the gateway may do with all of that, for the install's module to attach.

data "aws_caller_identity" "this" {}
data "aws_region" "this" {}
data "aws_partition" "this" {}

locals {
  account   = data.aws_caller_identity.this.account_id
  region    = data.aws_region.this.region
  partition = data.aws_partition.this.partition
  bucket    = "${var.prefix}-tools-${local.account}-${local.region}"
  arn       = "arn:${local.partition}:lambda:${local.region}:${local.account}"
  # Every tool's function, and everything under one (revisions, endpoints).
  tool_functions = ["${local.arn}:web-function/${var.prefix}-tool-*", "${local.arn}:web-function/${var.prefix}-tool-*/*"]
  logs = {
    builds      = "/${var.prefix}/builds"
    tools       = "/${var.prefix}/tools"
    tools_local = "/${var.prefix}/tools.local" # Lambda also writes to <group>.local
  }
}

# ---------------------------------------------------------------- The tools' bucket

resource "aws_s3_bucket" "tools" {
  bucket        = local.bucket
  force_destroy = var.force_destroy
  tags          = var.tags
}

resource "aws_s3_bucket_public_access_block" "tools" {
  bucket                  = aws_s3_bucket.tools.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "tools" {
  bucket = aws_s3_bucket.tools.id
  rule { object_ownership = "BucketOwnerEnforced" }
}

# Lambda only runs zips from a versioned bucket.
resource "aws_s3_bucket_versioning" "tools" {
  bucket = aws_s3_bucket.tools.id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "tools" {
  bucket = aws_s3_bucket.tools.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}

# Uploads that never built go after 3 days. Kept sources (kept/) and zips (artifacts/) stay until the
# tool is forgotten, which deletes every version of them.
resource "aws_s3_bucket_lifecycle_configuration" "tools" {
  bucket = aws_s3_bucket.tools.id
  rule {
    id     = "sources"
    status = "Enabled"
    filter { prefix = "sources/" }
    expiration { days = 3 }
    noncurrent_version_expiration { noncurrent_days = 1 }
  }
  rule {
    id     = "leftovers"
    status = "Enabled"
    filter {}
    expiration { expired_object_delete_marker = true }
    abort_incomplete_multipart_upload { days_after_initiation = 1 }
  }
  depends_on = [aws_s3_bucket_versioning.tools]
}

data "aws_iam_policy_document" "bucket" {
  # Lambda checks its own service may read a tool's zip when a revision is made (and fetches it as the
  # gateway: see gateway_policy). It names the revision, not the function: hence the * after the name.
  statement {
    sid = "LambdaReadsToolZips"
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
    actions   = ["s3:GetObject", "s3:GetObjectVersion"]
    resources = ["${aws_s3_bucket.tools.arn}/artifacts/*"]
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["${local.arn}:web-function/${var.prefix}-tool-*"]
    }
  }
  statement {
    sid    = "OnlyTLS"
    effect = "Deny"
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.tools.arn, "${aws_s3_bucket.tools.arn}/*"]
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "tools" {
  bucket     = aws_s3_bucket.tools.id
  policy     = data.aws_iam_policy_document.bucket.json
  depends_on = [aws_s3_bucket_public_access_block.tools]
}

# ---------------------------------------------------------------- Logs

resource "aws_cloudwatch_log_group" "this" {
  for_each          = local.logs
  name              = each.value
  retention_in_days = var.log_retention_days
  tags              = var.tags
}

# ---------------------------------------------------------------- Builds

data "aws_iam_policy_document" "codebuild_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["codebuild.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account]
    }
  }
}

resource "aws_iam_role" "builds" {
  name               = "${var.prefix}-tool-builds"
  assume_role_policy = data.aws_iam_policy_document.codebuild_trust.json
  tags               = var.tags
}

# What a build needs, and nothing else: read its source, write its zip, write its log. The buildspec
# also keeps a tool's own steps away from these credentials (see the adapter's README, "Builds").
data "aws_iam_policy_document" "builds" {
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.tools.arn}/sources/*"]
  }
  statement {
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.tools.arn}/artifacts/*"]
  }
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.this["builds"].arn}:*"]
  }
}

resource "aws_iam_role_policy" "builds" {
  name   = "builds"
  role   = aws_iam_role.builds.id
  policy = data.aws_iam_policy_document.builds.json
}

resource "aws_codebuild_project" "builds" {
  name          = "${var.prefix}-tool-builds"
  description   = "Builds Kuriko's tools: docker build, then packs the image for Lambda Web Functions."
  service_role  = aws_iam_role.builds.arn
  build_timeout = 30
  # Each build brings its own buildspec (the adapter's), so the project's own does nothing.
  source {
    type      = "NO_SOURCE"
    buildspec = "version: 0.2\nphases:\n  build:\n    commands:\n      - exit 1\n"
  }
  artifacts { type = "NO_ARTIFACTS" }
  environment {
    type            = "ARM_CONTAINER"
    image           = "aws/codebuild/amazonlinux-aarch64-standard:3.0"
    compute_type    = "BUILD_GENERAL1_SMALL"
    privileged_mode = true # docker build
  }
  logs_config {
    cloudwatch_logs { group_name = aws_cloudwatch_log_group.this["builds"].name }
  }
  tags       = var.tags
  depends_on = [aws_iam_role_policy.builds]
}

# ---------------------------------------------------------------- What tools run as

# Lambda doesn't say which account it's acting for when it takes a function's or a connector's role:
# with an aws:SourceAccount condition, it can't take either (tried). So the trust names the service only.
data "aws_iam_policy_document" "lambda_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "tools" {
  name               = "${var.prefix}-tools"
  description        = "Every Kuriko tool runs as this. It may only write the tools' logs."
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
  tags               = var.tags
}

data "aws_iam_policy_document" "tools" {
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.this["tools"].arn}:*", "${aws_cloudwatch_log_group.this["tools_local"].arn}:*"]
  }
}

resource "aws_iam_role_policy" "tools" {
  name   = "logs"
  role   = aws_iam_role.tools.id
  policy = data.aws_iam_policy_document.tools.json
}

# ---------------------------------------------------------------- No way out (egress_lockdown)

data "aws_availability_zones" "this" {
  state = "available"
}

# No internet gateway, no NAT, no routes, no DNS, and a security group that lets nothing out: tools
# reach nothing at all, not even a name lookup. Their logs still arrive (Lambda delivers them).
resource "aws_vpc" "tools" {
  count              = var.egress_lockdown ? 1 : 0
  cidr_block         = var.tools_network
  enable_dns_support = false
  tags               = merge(var.tags, { Name = "${var.prefix}-tools" })
}

resource "aws_subnet" "tools" {
  count             = var.egress_lockdown ? 2 : 0
  vpc_id            = aws_vpc.tools[0].id
  cidr_block        = cidrsubnet(var.tools_network, 2, count.index)
  availability_zone = data.aws_availability_zones.this.names[count.index]
  tags              = merge(var.tags, { Name = "${var.prefix}-tools-${count.index}" })
}

resource "aws_security_group" "tools" {
  count       = var.egress_lockdown ? 1 : 0
  name        = "${var.prefix}-tools"
  description = "Kuriko tools: nothing in, nothing out"
  vpc_id      = aws_vpc.tools[0].id
  # No ingress or egress blocks: Terraform removes the default allow-all egress rule.
  tags = var.tags
}

resource "aws_iam_role" "connector" {
  count              = var.egress_lockdown ? 1 : 0
  name               = "${var.prefix}-tools-connector"
  description        = "Lets Lambda manage the network interfaces of Kuriko tools' network connector."
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
  tags               = var.tags
}

resource "aws_iam_role_policy_attachment" "connector" {
  count      = var.egress_lockdown ? 1 : 0
  role       = aws_iam_role.connector[0].name
  policy_arn = "arn:${local.partition}:iam::aws:policy/AWSLambdaNetworkConnectorOperatorPolicy"
}

resource "aws_lambdacore_network_connector" "tools" {
  count         = var.egress_lockdown ? 1 : 0
  name          = "${var.prefix}-tools"
  operator_role = aws_iam_role.connector[0].arn
  configuration {
    vpc_egress_configuration {
      subnet_ids                        = aws_subnet.tools[*].id
      security_group_ids                = [aws_security_group.tools[0].id]
      network_protocol                  = "IPv4"
      associated_compute_resource_types = ["WebFunction"]
    }
  }
  depends_on = [aws_iam_role_policy_attachment.connector]
}

# ---------------------------------------------------------------- People's tokens

resource "aws_kms_key" "user_tokens" {
  description             = "Kuriko: seals people's connection tokens. Losing it makes every stored token unreadable."
  enable_key_rotation     = true
  deletion_window_in_days = var.kms_deletion_window_days
  tags                    = var.tags
}

resource "aws_kms_alias" "user_tokens" {
  name          = "alias/${var.prefix}-user-tokens"
  target_key_id = aws_kms_key.user_tokens.key_id
}

# ---------------------------------------------------------------- What the gateway may do

data "aws_iam_policy_document" "gateway" {
  # Make, change and remove tools' functions, revisions and endpoints: its own tools' only.
  statement {
    sid = "ToolFunctions"
    actions = [
      "lambda:GetWebFunction", "lambda:DeleteWebFunction",
      "lambda:CreateWebFunctionRevision", "lambda:GetWebFunctionRevision", "lambda:ListWebFunctionRevisions", "lambda:DeleteWebFunctionRevision",
      "lambda:GetWebFunctionEndpoint", "lambda:ListWebFunctionEndpoints", "lambda:DeleteWebFunctionEndpoint",
      "lambda:ListTags", "lambda:TagResource", "lambda:UntagResource",
      "lambda:InvokeWebFunctionEndpoint",
    ]
    resources = local.tool_functions
  }
  # Every endpoint takes signed requests only: the gateway can't make a tool public, even by mistake.
  statement {
    sid       = "ToolEndpointsSignedOnly"
    actions   = ["lambda:CreateWebFunction", "lambda:CreateWebFunctionEndpoint"]
    resources = local.tool_functions
    condition {
      test     = "StringEquals"
      variable = "lambda:Request/WebFunctionAuthType"
      values   = ["IamAuth"]
    }
  }
  statement {
    sid       = "ToolEndpointsStaySignedOnly"
    actions   = ["lambda:UpdateWebFunctionEndpoint"]
    resources = local.tool_functions
    condition {
      test     = "StringEqualsIfExists"
      variable = "lambda:Request/WebFunctionAuthType"
      values   = ["IamAuth"]
    }
  }
  statement {
    sid       = "ListToolFunctions"
    actions   = ["lambda:ListWebFunctions"]
    resources = ["*"] # takes no resource
  }
  # Tools run as the tools' role, and only that.
  statement {
    sid       = "ToolsRunAsToolsRole"
    actions   = ["iam:PassRole"]
    resources = [aws_iam_role.tools.arn]
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["lambda.amazonaws.com"]
    }
  }
  dynamic "statement" {
    for_each = var.egress_lockdown ? [1] : []
    content {
      sid       = "ToolsUseTheConnector"
      actions   = ["lambda:PassNetworkConnector"]
      resources = ["*"] # takes no resource (see README: what this can't limit)
    }
  }
  # Lambda fetches a tool's zip, by version, as whoever makes the revision: the gateway (tried: without
  # this, every deploy fails with AccessDenied for the gateway's role). The bucket's policy is also needed.
  statement {
    sid       = "LambdaFetchesZipsAsTheGateway"
    actions   = ["s3:GetObjectVersion"]
    resources = ["${aws_s3_bucket.tools.arn}/artifacts/*"]
  }
  # Upload links (signed as the gateway), kept sources, built zips, and forgetting a tool.
  statement {
    sid       = "ToolFiles"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObjectVersion"]
    resources = ["${aws_s3_bucket.tools.arn}/sources/*", "${aws_s3_bucket.tools.arn}/kept/*", "${aws_s3_bucket.tools.arn}/artifacts/*"]
  }
  statement {
    sid       = "ListToolFiles"
    actions   = ["s3:ListBucket", "s3:ListBucketVersions"]
    resources = [aws_s3_bucket.tools.arn]
  }
  statement {
    sid       = "Builds"
    actions   = ["codebuild:StartBuild", "codebuild:BatchGetBuilds"]
    resources = [aws_codebuild_project.builds.arn]
  }
  statement {
    sid       = "BuildLogs"
    actions   = ["logs:GetLogEvents"]
    resources = ["${aws_cloudwatch_log_group.this["builds"].arn}:*"]
  }
  statement {
    sid       = "PeoplesTokens"
    actions   = ["kms:GenerateDataKey", "kms:Decrypt"]
    resources = [aws_kms_key.user_tokens.arn]
  }
}

resource "aws_iam_policy" "gateway" {
  name        = "${var.prefix}-gateway-tools"
  description = "What Kuriko's gateway may do with tools: their functions, builds and files, and the tokens key."
  policy      = data.aws_iam_policy_document.gateway.json
  tags        = var.tags
}
