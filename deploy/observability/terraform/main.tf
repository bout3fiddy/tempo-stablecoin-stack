terraform {
  required_version = ">= 1.7.0, < 2.0.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.40.0"
    }
  }
}

variable "account_id" {
  type = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "Supply the approved commercial AWS account."
  }
}

variable "region" {
  type = string
  validation {
    condition     = can(regex("^(us|eu|ap|sa|ca|me|af|il|mx)-[a-z]+-[0-9]+$", var.region))
    error_message = "Supply a commercial AWS region."
  }
}

variable "retention_days" {
  type    = number
  default = 14
  validation {
    condition     = contains([1, 3, 5, 7, 14, 30], var.retention_days)
    error_message = "Choose 1, 3, 5, 7, 14 or 30 days."
  }
}

variable "instance_role_name" {
  description = "Existing EC2 instance-profile role name. This stack does not create a host."
  type        = string
}

variable "support_role_name" {
  description = "Existing, separately governed support identity role in this account."
  type        = string
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.account_id]
}

data "aws_iam_role" "instance" {
  name = var.instance_role_name
}

data "aws_iam_role" "support" {
  name = var.support_role_name
}

locals {
  group     = "/demousd/diagnostics"
  stream    = "structured"
  group_arn = "arn:aws:logs:${var.region}:${var.account_id}:log-group:${local.group}"
  tls       = { Bool = { "aws:SecureTransport" = "true" } }
}

resource "aws_kms_key" "logs" {
  description         = "demousd retained diagnostics in ${var.region}"
  enable_key_rotation = true
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AccountKeyAdministration"
        Effect    = "Allow"
        Principal = { AWS = "arn:aws:iam::${var.account_id}:root" }
        Action    = "kms:*"
        Resource  = "*"
      },
      {
        Sid       = "RegionalLogsKeyMetadata"
        Effect    = "Allow"
        Principal = { Service = "logs.${var.region}.amazonaws.com" }
        Action    = "kms:DescribeKey"
        Resource  = "*"
      },
      {
        Sid       = "RegionalLogsForOneGroup"
        Effect    = "Allow"
        Principal = { Service = "logs.${var.region}.amazonaws.com" }
        Action    = ["kms:Encrypt", "kms:Decrypt", "kms:ReEncrypt*", "kms:GenerateDataKey*"]
        Resource  = "*"
        Condition = { ArnEquals = { "kms:EncryptionContext:aws:logs:arn" = local.group_arn } }
      }
    ]
  })
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_cloudwatch_log_group" "diagnostics" {
  name              = local.group
  retention_in_days = var.retention_days
  kms_key_id        = aws_kms_key.logs.arn
  skip_destroy      = true
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_cloudwatch_log_stream" "structured" {
  name           = local.stream
  log_group_name = aws_cloudwatch_log_group.diagnostics.name
  lifecycle {
    prevent_destroy = true
  }
}

output "collector_env" {
  description = "Public only. Install unchanged on the matching EC2 host."
  value       = <<-ENV
    DIAG_REGION=${var.region}
    DIAG_ACCOUNT=${var.account_id}
    DIAG_GROUP_ARN=${local.group_arn}
    DIAG_WRITER_ARN=${aws_iam_role.writer.arn}
  ENV
}

output "support_reader_arn" {
  value = aws_iam_role.reader.arn
}
