# What the AWS adapter's real tests run against (packages/adapters/aws/README.md, "Against real AWS"):
# the tools module, plus a stand-in for the gateway's role with only the module's gateway_policy, the
# contract's test secret, and rotating the test key. The tests run as that role, so they check the policy is enough, not just the code.
#
#   AWS_PROFILE=<a test account> AWS_REGION=eu-west-2 terraform apply
#   eval "$(terraform output -raw env)"     # the KURIKO_AWS_TEST_* settings
#   (then assume the role in gateway_role, as the README shows, and run the tests)
#   terraform destroy

terraform {
  required_version = ">= 1.11"
  required_providers {
    aws = { source = "hashicorp/aws", version = "6.75.0" }
  }
}

provider "aws" {}

module "tools" {
  source        = "../"
  prefix        = "kuriko-test"
  force_destroy = true
  # The shortest AWS allows: a test key has nothing to keep.
  kms_deletion_window_days = 7
  tags                     = { "kuriko-test" = "true" }
}

data "aws_caller_identity" "this" {}

# Anyone in the account allowed to assume it, by their own permissions: only a test account's people.
resource "aws_iam_role" "gateway" {
  name                 = "kuriko-test-gateway"
  max_session_duration = 3600
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { AWS = "arn:aws:iam::${data.aws_caller_identity.this.account_id}:root" } }]
  })
}

resource "aws_iam_role_policy_attachment" "gateway" {
  role       = aws_iam_role.gateway.name
  policy_arn = module.tools.gateway_policy_arn
}

# The contract reads one secret it knows the value of. Not a secret: a test value.
resource "aws_secretsmanager_secret" "contract" {
  name                    = "kuriko-contract-secret"
  recovery_window_in_days = 0
}

resource "aws_secretsmanager_secret_version" "contract" {
  secret_id     = aws_secretsmanager_secret.contract.id
  secret_string = "contract-secret-value"
}

# Test-only, beyond the gateway's own policy: the contract's secret, and rotating the key on demand
# (the keys test checks a token sealed before a rotation still opens after).
resource "aws_iam_role_policy" "tests" {
  name = "tests"
  role = aws_iam_role.gateway.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = aws_secretsmanager_secret.contract.arn },
      { Effect = "Allow", Action = "kms:RotateKeyOnDemand", Resource = module.tools.gateway_settings.KURIKO_AWS_KMS_KEY },
    ]
  })
}

output "gateway_role" {
  value = aws_iam_role.gateway.arn
}

output "env" {
  description = "The real tests' settings, as shell exports."
  value = join("\n", [for k, v in {
    KURIKO_AWS_TEST_ACCOUNT          = data.aws_caller_identity.this.account_id
    KURIKO_AWS_TEST_KMS_KEY          = module.tools.gateway_settings.KURIKO_AWS_KMS_KEY
    KURIKO_AWS_TEST_BUILD_BUCKET     = module.tools.bucket
    KURIKO_AWS_TEST_BUILD_PROJECT    = module.tools.build_project
    KURIKO_AWS_TEST_TOOL_ROLE        = module.tools.gateway_settings.KURIKO_AWS_TOOLS_ROLE
    KURIKO_AWS_TEST_TOOL_LOGS        = module.tools.gateway_settings.KURIKO_AWS_TOOLS_LOG_GROUP
    KURIKO_AWS_TEST_EGRESS_CONNECTOR = module.tools.gateway_settings.KURIKO_AWS_EGRESS_CONNECTOR
  } : "export ${k}=${v}"])
}
