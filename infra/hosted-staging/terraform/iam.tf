# Three EC2 duties, each its own role: runtime (host), backup writer (temporary profile swap on
# the fenced host) and restore reader (AZ B host). None may administer IAM, KMS, S3 or EC2.
resource "aws_iam_role" "host" {
  count              = local.host_count
  name               = "${var.run_id}-host"
  path               = local.role_path
  assume_role_policy = local.ec2_trust
}

resource "aws_iam_instance_profile" "host" {
  count = local.host_count
  name  = "${var.run_id}-host"
  path  = local.role_path
  role  = aws_iam_role.host[0].name
}

resource "aws_iam_role_policy" "runtime" {
  count = local.host_count
  name  = "runtime"
  role  = aws_iam_role.host[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "LoadRuntimeFiles"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = [for role in sort(keys(var.secret_arns)) : var.secret_arns[role]]
      },
      {
        Sid       = "VerifyVolumeAndOpenSession"
        Effect    = "Allow"
        Action    = concat(["ec2:DescribeVolumes"], local.session_actions)
        Resource  = "*"
        Condition = local.regional
      },
      {
        Sid       = "AssumeDiagnosticWriter"
        Effect    = "Allow"
        Action    = "sts:AssumeRole"
        Resource  = aws_iam_role.writer[0].arn
        Condition = local.tls
      },
    ]
  })
}

resource "aws_iam_role" "backup" {
  count              = local.host_count
  name               = "${var.run_id}-backup"
  path               = local.role_path
  assume_role_policy = local.ec2_trust
}

resource "aws_iam_instance_profile" "backup" {
  count = local.host_count
  name  = "${var.run_id}-backup"
  path  = local.role_path
  role  = aws_iam_role.backup[0].name
}

resource "aws_iam_role_policy" "backup" {
  count = local.host_count
  name  = "locked-archive-writer"
  role  = aws_iam_role.backup[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "VerifySourceAndOpenSession"
        Effect    = "Allow"
        Action    = concat(["ec2:DescribeVolumes"], local.session_actions)
        Resource  = "*"
        Condition = local.regional
      },
      {
        Sid       = "CheckRecoveryBucket"
        Effect    = "Allow"
        Action    = local.bucket_guards
        Resource  = aws_s3_bucket.recovery.arn
        Condition = local.tls
      },
      {
        Sid       = "PutLockedArchive"
        Effect    = "Allow"
        Action    = ["s3:PutObject", "s3:PutObjectRetention"]
        Resource  = "${aws_s3_bucket.recovery.arn}/demousd/*"
        Condition = local.tls
      },
      {
        Sid       = "EncryptArchive"
        Effect    = "Allow"
        Action    = "kms:GenerateDataKey"
        Resource  = aws_kms_key.recovery.arn
        Condition = local.via_s3
      },
    ]
  })
}

resource "aws_iam_role" "restore" {
  count              = local.restore_count
  name               = "${var.run_id}-restore"
  path               = local.role_path
  assume_role_policy = local.ec2_trust
}

resource "aws_iam_instance_profile" "restore" {
  count = local.restore_count
  name  = "${var.run_id}-restore"
  path  = local.role_path
  role  = aws_iam_role.restore[0].name
}

resource "aws_iam_role_policy" "restore" {
  count = local.restore_count
  name  = "exact-version-reader"
  role  = aws_iam_role.restore[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "VerifyVolumeAndOpenSession"
        Effect    = "Allow"
        Action    = concat(["ec2:DescribeVolumes"], local.session_actions)
        Resource  = "*"
        Condition = local.regional
      },
      {
        Sid       = "CheckRecoveryBucket"
        Effect    = "Allow"
        Action    = local.bucket_guards
        Resource  = aws_s3_bucket.recovery.arn
        Condition = local.tls
      },
      {
        Sid       = "ReadArchiveVersion"
        Effect    = "Allow"
        Action    = ["s3:GetObjectRetention", "s3:GetObjectVersion"]
        Resource  = "${aws_s3_bucket.recovery.arn}/demousd/*"
        Condition = local.tls
      },
      {
        Sid       = "DecryptArchive"
        Effect    = "Allow"
        Action    = "kms:Decrypt"
        Resource  = aws_kms_key.recovery.arn
        Condition = local.via_s3
      },
    ]
  })
}
