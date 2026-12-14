terraform {
  required_version = ">= 1.11" # write-only attributes (aws_db_instance.password_wo) and ephemeral values
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.75.0"
      # CloudFront's certificate must be in us-east-1, wherever the install is.
      configuration_aliases = [aws.us_east_1]
    }
    random = { source = "hashicorp/random", version = "3.8.1" }
  }
}
