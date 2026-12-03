# The isolated Fee AMM pool funding broker for one hosted run (eu-north-1): a dedicated
# non-exportable secp256k1 float key, its durable journal, a broker role that alone may sign
# with the key, one published Lambda version, and an inline policy on the run's existing EC2 role
# that may invoke only that version. No host, address, DNS name, function URL or resource-based
# Lambda permission is created, and no existing trust policy changes.
# deploy/pool-broker/apply packages the function and applies this root.
#
# The function reserves no concurrency: the account allows 10 concurrent executions, all
# unreserved, and Lambda keeps at least 10 unreserved. Concurrent invocations are safe because
# the journal's lane record serializes every economic step (nonce, fee, faucet refill, rolling
# budget) with conditional writes before any effect; the host relay invokes one at a time.

terraform {
  required_version = ">= 1.11.0, < 2.0.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.36.0"
    }
  }

  # Run-specific key, encrypted and locked; never the staging root's key.
  backend "s3" {
    encrypt      = true
    use_lockfile = true
  }
}

variable "account_id" {
  type = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "Supply the dedicated staging account."
  }
}

variable "run_id" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,30}$", var.run_id))
    error_message = "Supply the hosted run's ID."
  }
}

variable "instance_role_name" {
  description = "The run's existing EC2 host role (<run_id>-host); this adds one inline policy."
  type        = string
}

variable "package_path" {
  description = "The broker package zip built by deploy/pool-broker/apply."
  type        = string
}

variable "manifest_sha256" {
  description = "Digest of the serving manifest packaged as manifest.json."
  type        = string
  validation {
    condition     = can(regex("^[a-f0-9]{64}$", var.manifest_sha256))
    error_message = "Supply the serving manifest's SHA-256."
  }
}

variable "treasury_role_arns" {
  description = "Treasury signing roles the EC2 role must never assume once the broker serves."
  type        = list(string)
  default     = []
}

variable "rpc_url" {
  description = "Optional Moderato RPC for the broker; empty uses the chain's default."
  type        = string
  default     = ""
}

provider "aws" {
  region              = local.region
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = { Project = "demousd-staging", RunId = var.run_id, Component = "pool-broker" }
  }
}

locals {
  region        = "eu-north-1"
  role_path     = "/demousd-staging/"
  function_name = "${var.run_id}-pool-broker"
  function_arn  = "arn:aws:lambda:${local.region}:${var.account_id}:function:${local.function_name}"
  log_group     = "/aws/lambda/${local.function_name}"
  tls           = { Bool = { "aws:SecureTransport" = "true" } }
}

data "aws_iam_role" "instance" {
  name = var.instance_role_name
}

# ---------------------------------------------------------------- broker identity

resource "aws_iam_role" "broker" {
  name = "${var.run_id}-pool-broker"
  path = local.role_path
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

# ---------------------------------------------------------------- float key

resource "aws_kms_key" "float" {
  description              = "demousd ${var.run_id} Fee AMM float (pool broker signs only)"
  customer_master_key_spec = "ECC_SECG_P256K1"
  key_usage                = "SIGN_VERIFY"
  deletion_window_in_days  = 30
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AccountAdministersButCannotSign"
        Effect    = "Allow"
        Principal = { AWS = "arn:aws:iam::${var.account_id}:root" }
        Action = [
          "kms:CancelKeyDeletion", "kms:Create*", "kms:Delete*", "kms:Describe*",
          "kms:Disable*", "kms:Enable*", "kms:Get*", "kms:List*", "kms:Put*", "kms:Revoke*",
          "kms:ScheduleKeyDeletion", "kms:TagResource", "kms:UntagResource", "kms:Update*",
        ]
        Resource = "*"
      },
      {
        Sid       = "BrokerReadsItsPublicKey"
        Effect    = "Allow"
        Principal = { AWS = aws_iam_role.broker.arn }
        Action    = ["kms:DescribeKey", "kms:GetPublicKey"]
        Resource  = "*"
      },
      {
        Sid       = "BrokerSignsDigests"
        Effect    = "Allow"
        Principal = { AWS = aws_iam_role.broker.arn }
        Action    = "kms:Sign"
        Resource  = "*"
        Condition = {
          StringEquals = {
            "kms:MessageType"      = "DIGEST"
            "kms:SigningAlgorithm" = "ECDSA_SHA_256"
          }
        }
      },
      {
        Sid       = "NobodyElseSigns"
        Effect    = "Deny"
        Principal = { AWS = "*" }
        Action    = "kms:Sign"
        Resource  = "*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = aws_iam_role.broker.arn } }
      },
    ]
  })
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_kms_alias" "float" {
  name          = "alias/${var.run_id}-pool-float"
  target_key_id = aws_kms_key.float.key_id
}

# ---------------------------------------------------------------- journal

resource "aws_dynamodb_table" "journal" {
  name                        = "${var.run_id}-pool-broker-journal"
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "pk"
  deletion_protection_enabled = true

  attribute {
    name = "pk"
    type = "S"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  lifecycle {
    prevent_destroy = true
  }
}

# ---------------------------------------------------------------- function

resource "aws_cloudwatch_log_group" "broker" {
  name              = local.log_group
  retention_in_days = 14
}

resource "aws_iam_role_policy" "broker" {
  name = "pool-broker"
  role = aws_iam_role.broker.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ReadFloatPublicKey"
        Effect   = "Allow"
        Action   = ["kms:DescribeKey", "kms:GetPublicKey"]
        Resource = aws_kms_key.float.arn
      },
      {
        Sid      = "SignFloatDigests"
        Effect   = "Allow"
        Action   = "kms:Sign"
        Resource = aws_kms_key.float.arn
        Condition = {
          StringEquals = {
            "kms:MessageType"      = "DIGEST"
            "kms:SigningAlgorithm" = "ECDSA_SHA_256"
          }
        }
      },
      {
        Sid       = "ConditionalJournal"
        Effect    = "Allow"
        Action    = ["dynamodb:ConditionCheckItem", "dynamodb:GetItem", "dynamodb:PutItem"]
        Resource  = aws_dynamodb_table.journal.arn
        Condition = local.tls
      },
      {
        Sid      = "OwnLogs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.broker.arn}:*"
      },
    ]
  })
}

resource "aws_lambda_function" "broker" {
  function_name    = local.function_name
  description      = "demousd Fee AMM pool broker: one fixed float mint per ID"
  role             = aws_iam_role.broker.arn
  runtime          = "nodejs24.x"
  handler          = "index.handler"
  architectures    = ["arm64"]
  filename         = var.package_path
  source_code_hash = filebase64sha256(var.package_path)
  memory_size      = 512
  timeout          = 30
  publish          = true

  environment {
    variables = merge(
      {
        POOL_BROKER_KEY_ARN         = aws_kms_key.float.arn
        POOL_BROKER_TABLE           = aws_dynamodb_table.journal.name
        POOL_BROKER_MANIFEST_SHA256 = var.manifest_sha256
        NODE_OPTIONS                = "--disable-warning=ExperimentalWarning"
      },
      var.rpc_url == "" ? {} : { POOL_BROKER_RPC_URL = var.rpc_url },
    )
  }

  depends_on = [aws_cloudwatch_log_group.broker, aws_iam_role_policy.broker]
}

# ---------------------------------------------------------------- EC2 invokes the pinned version

resource "aws_iam_role_policy" "instance_invokes_broker" {
  name = "pool-broker-invoke"
  role = data.aws_iam_role.instance.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [
        {
          Sid      = "InvokePinnedBrokerVersion"
          Effect   = "Allow"
          Action   = "lambda:InvokeFunction"
          Resource = aws_lambda_function.broker.qualified_arn
        },
        {
          Sid       = "NeverLatestOrOtherBrokerActions"
          Effect    = "Deny"
          NotAction = "lambda:InvokeFunction"
          Resource  = [local.function_arn, "${local.function_arn}:*"]
        },
        {
          Sid      = "NeverUnpinnedInvoke"
          Effect   = "Deny"
          Action   = "lambda:InvokeFunction"
          Resource = [local.function_arn, "${local.function_arn}:$LATEST"]
        },
        {
          Sid      = "NeverTheFloatKey"
          Effect   = "Deny"
          Action   = "kms:*"
          Resource = aws_kms_key.float.arn
        },
        {
          Sid      = "NeverTheJournal"
          Effect   = "Deny"
          Action   = "dynamodb:*"
          Resource = [aws_dynamodb_table.journal.arn, "${aws_dynamodb_table.journal.arn}/*"]
        },
        {
          Sid      = "NeverTheBrokerRole"
          Effect   = "Deny"
          Action   = ["iam:PassRole", "sts:AssumeRole", "iam:*"]
          Resource = aws_iam_role.broker.arn
        },
        {
          Sid      = "NeverAFunctionUrl"
          Effect   = "Deny"
          Action   = ["lambda:CreateFunctionUrlConfig", "lambda:UpdateFunctionUrlConfig"]
          Resource = "*"
        },
      ],
      length(var.treasury_role_arns) == 0 ? [] : [{
        Sid      = "NeverTheTreasury"
        Effect   = "Deny"
        Action   = "sts:AssumeRole"
        Resource = var.treasury_role_arns
      }],
    )
  })
}

# ---------------------------------------------------------------- outputs

output "relay_env" {
  description = "Public only: the host relay's environment (deploy/pool-broker/relay.ts)."
  value       = <<-ENV
    POOL_BROKER_FUNCTION=${aws_lambda_function.broker.function_name}
    POOL_BROKER_VERSION=${aws_lambda_function.broker.version}
    POOL_BROKER_MANIFEST_SHA256=${var.manifest_sha256}
    AWS_REGION=${local.region}
  ENV
}

output "broker" {
  value = {
    function      = aws_lambda_function.broker.function_name
    version       = aws_lambda_function.broker.version
    qualified_arn = aws_lambda_function.broker.qualified_arn
    float_key_arn = aws_kms_key.float.arn
    journal       = aws_dynamodb_table.journal.name
    instance_role = data.aws_iam_role.instance.arn
    broker_role   = aws_iam_role.broker.arn
  }
}
