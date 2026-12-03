# Same contract as deploy/observability/terraform, but disposable and owned by this run's state:
# no prevent_destroy, and skip_destroy is explicitly false. The collector pins these exact group,
# stream and role names, so one run per account at a time; an existing name fails the apply instead
# of being adopted.
resource "aws_kms_key" "logs" {
  description             = "${var.run_id} retained diagnostics"
  enable_key_rotation     = true
  deletion_window_in_days = 30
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
        Principal = { Service = "logs.${local.region}.amazonaws.com" }
        Action    = "kms:DescribeKey"
        Resource  = "*"
      },
      {
        Sid       = "RegionalLogsForOneGroup"
        Effect    = "Allow"
        Principal = { Service = "logs.${local.region}.amazonaws.com" }
        Action    = ["kms:Encrypt", "kms:Decrypt", "kms:ReEncrypt*", "kms:GenerateDataKey*"]
        Resource  = "*"
        Condition = { ArnEquals = { "kms:EncryptionContext:aws:logs:arn" = local.log_group_arn } }
      },
    ]
  })
}

resource "aws_cloudwatch_log_group" "diagnostics" {
  name              = local.log_group
  retention_in_days = var.log_retention_days
  kms_key_id        = aws_kms_key.logs.arn

  # The provider default, stated so plans (including mock plans) show a known false, not null.
  skip_destroy = false
}

resource "aws_cloudwatch_log_stream" "structured" {
  name           = local.log_stream
  log_group_name = aws_cloudwatch_log_group.diagnostics.name
}

locals {
  kms_logs_use = {
    Effect   = "Allow"
    Resource = aws_kms_key.logs.arn
    Condition = merge(local.tls, {
      StringEquals = { "kms:ViaService" = "logs.${local.region}.amazonaws.com" }
      ArnEquals    = { "kms:EncryptionContext:aws:logs:arn" = local.log_group_arn }
    })
  }
}

# Writer exists only while the host does; only the host role may assume it.
resource "aws_iam_role" "writer" {
  count = local.host_count
  name  = local.writer_role
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { AWS = aws_iam_role.host[0].arn }
      Condition = local.tls
    }]
  })
}

resource "aws_iam_role_policy" "write" {
  count = local.host_count
  name  = "one-stream"
  role  = aws_iam_role.writer[0].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Action    = "logs:PutLogEvents"
        Resource  = "${local.log_group_arn}:log-stream:${aws_cloudwatch_log_stream.structured.name}"
        Condition = local.tls
      },
      merge(local.kms_logs_use, { Action = ["kms:GenerateDataKey", "kms:Encrypt"] }),
    ]
  })
}

# Reader survives retirement so redacted evidence stays retrievable until final teardown.
resource "aws_iam_role" "reader" {
  name = local.reader_role
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { AWS = var.support_role_arn }
      Condition = local.tls
    }]
  })
}

resource "aws_iam_role_policy" "read" {
  name = "filter-one-group"
  role = aws_iam_role.reader.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Action    = "logs:FilterLogEvents"
        Resource  = "${local.log_group_arn}:*"
        Condition = local.tls
      },
      merge(local.kms_logs_use, { Action = "kms:Decrypt" }),
    ]
  })
}
