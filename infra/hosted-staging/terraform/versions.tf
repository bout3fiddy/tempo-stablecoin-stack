terraform {
  required_version = ">= 1.11.0, < 2.0.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.36.0"
    }
  }

  # Run-specific key, encrypted and locked. Never the release root's backend key.
  backend "s3" {
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region              = local.region
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = { Project = "demousd-staging", RunId = var.run_id }
  }
}

data "aws_caller_identity" "operator" {
  lifecycle {
    postcondition {
      condition     = self.account_id == var.account_id
      error_message = "The active AWS account must be the dedicated staging account."
    }
  }
}
