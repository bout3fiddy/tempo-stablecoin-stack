locals {
  kms_context = merge(local.tls, {
    StringEquals = { "kms:ViaService" = "logs.${var.region}.amazonaws.com" }
    ArnEquals    = { "kms:EncryptionContext:aws:logs:arn" = local.group_arn }
  })
  kms_use = {
    Effect    = "Allow"
    Resource  = aws_kms_key.logs.arn
    Condition = local.kms_context
  }
  assume = {
    Effect    = "Allow"
    Action    = "sts:AssumeRole"
    Condition = local.tls
  }
}

resource "aws_iam_role" "writer" {
  name = "demousd-diagnostic-writer-${var.region}"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [merge(local.assume, {
      Principal = { AWS = data.aws_iam_role.instance.arn }
    })]
  })
}

resource "aws_iam_role_policy" "delegate" {
  name = "assume-diagnostic-writer-${var.region}"
  role = data.aws_iam_role.instance.name
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [merge(local.assume, { Resource = aws_iam_role.writer.arn })]
  })
}

resource "aws_iam_role_policy" "write" {
  name = "one-stream"
  role = aws_iam_role.writer.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "logs:PutLogEvents"
      Resource  = "${local.group_arn}:log-stream:${aws_cloudwatch_log_stream.structured.name}"
      Condition = local.tls
    }, merge(local.kms_use, { Action = ["kms:GenerateDataKey", "kms:Encrypt"] })]
  })
}

resource "aws_iam_role" "reader" {
  name = "demousd-diagnostic-reader-${var.region}"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [merge(local.assume, {
      Principal = { AWS = data.aws_iam_role.support.arn }
    })]
  })
  lifecycle {
    precondition {
      condition     = lower(var.instance_role_name) != lower(var.support_role_name)
      error_message = "Support and EC2 must have separate source roles."
    }
  }
}

resource "aws_iam_role_policy" "read" {
  name = "filter-one-group"
  role = aws_iam_role.reader.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "logs:FilterLogEvents"
      Resource  = "${local.group_arn}:*"
      Condition = local.tls
    }, merge(local.kms_use, { Action = "kms:Decrypt" })]
  })
}
