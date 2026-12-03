# Run-owned regional S3 recovery store for ops/s3-recovery. COMPLIANCE retention cannot be
# shortened, so teardown is two-phase: retire, then destroy after every version's lock expires.
resource "aws_kms_key" "recovery" {
  description             = "${var.run_id} recovery archives"
  enable_key_rotation     = true
  deletion_window_in_days = 30
}

resource "aws_s3_bucket" "recovery" {
  bucket              = local.bucket
  object_lock_enabled = true
  force_destroy       = false
}

resource "aws_s3_bucket_ownership_controls" "recovery" {
  bucket = aws_s3_bucket.recovery.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "recovery" {
  bucket                  = aws_s3_bucket.recovery.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "recovery" {
  bucket = aws_s3_bucket.recovery.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "recovery" {
  bucket = aws_s3_bucket.recovery.id

  # SSE-C is blocked: S3's default for new buckets, declared so a refreshed plan stays a no-op.
  rule {
    bucket_key_enabled       = false
    blocked_encryption_types = ["SSE-C"]

    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.recovery.arn
    }
  }
}

resource "aws_s3_bucket_object_lock_configuration" "recovery" {
  bucket = aws_s3_bucket.recovery.id

  rule {
    default_retention {
      mode = "COMPLIANCE"
      days = 35
    }
  }

  depends_on = [aws_s3_bucket_versioning.recovery]
}

resource "aws_s3_bucket_policy" "recovery" {
  bucket = aws_s3_bucket.recovery.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.recovery.arn, "${aws_s3_bucket.recovery.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
      {
        Sid       = "DenyLegacyTls"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.recovery.arn, "${aws_s3_bucket.recovery.arn}/*"]
        Condition = { NumericLessThan = { "s3:TlsVersion" = "1.2" } }
      },
      {
        Sid         = "DenyWritesOutsideBackupPrefix"
        Effect      = "Deny"
        Principal   = "*"
        Action      = "s3:PutObject"
        NotResource = "${aws_s3_bucket.recovery.arn}/demousd/*"
      },
      {
        Sid       = "DenyOtherKey"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.recovery.arn}/*"
        Condition = {
          StringNotEquals = {
            "s3:x-amz-server-side-encryption-aws-kms-key-id" = aws_kms_key.recovery.arn
          }
        }
      },
      {
        Sid       = "DenyOtherClass"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.recovery.arn}/*"
        Condition = { StringNotEquals = { "s3:x-amz-storage-class" = "STANDARD" } }
      },
      {
        Sid       = "DenyWithoutCompliance"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.recovery.arn}/*"
        Condition = { StringNotEquals = { "s3:object-lock-mode" = "COMPLIANCE" } }
      },
    ]
  })

  depends_on = [aws_s3_bucket_public_access_block.recovery]
}

# Wallet recovery is independent of ledger archive/restore above. Null leaves existing runs alone.
variable "wallet_recovery" {
  type = object({
    # Two unused aligned blocks of one size, /24 or /26, in the deployment VPC: one in each
    # reviewed AZ. Equal size, alignment and distinctness make them disjoint; AWS refuses any
    # overlap with an existing subnet or a block outside the VPC, so nothing is displaced.
    private_cidrs = tuple([string, string])
    # An exact mailbox identity verified in Stockholm (not a wildcard or sending domain). A demo
    # whose sender is its own test_recipient is bootstrapped by the demo mailbox's single
    # Stockholm domain identity instead (demo-inbox.tf).
    sender = string
    # Optional single, verified hosted E2E recipient. This is NOT a public rollout. Without it the
    # authority mails any enrolled address, which needs SES production access in Stockholm.
    test_recipient = optional(string)
    # The Terraform operator's durable IAM user/role ARN, not an STS session or workload role.
    # With demo_inbox it is also the only principal that may read the demo mailbox.
    key_admin_arn = string
    # Demo only: receive the demo mailbox's mail in SES (demo-inbox.tf). That mailbox is
    # test_recipient, or the sender without one. It must be on a direct subdomain of rp_hostname,
    # so the domain's own MX and mail are never touched.
    demo_inbox = optional(bool, false)
    # Stockholm demo override. Other runtimes retain the seven-day default.
    recovery_period_seconds = optional(number, 20)
    # Infrastructure can be provisioned before these release pins are available.
    release = optional(object({
      cap_units = number
    }))
  })
  default = null

  validation {
    condition = var.wallet_recovery == null ? true : (
      var.phase == "active" &&
      floor(var.wallet_recovery.recovery_period_seconds) ==
      var.wallet_recovery.recovery_period_seconds &&
      var.wallet_recovery.recovery_period_seconds >= 1 &&
      var.wallet_recovery.recovery_period_seconds <= 604800 &&
      (var.wallet_recovery.release == null ? true : (
        var.wallet_recovery.release.cap_units == floor(var.wallet_recovery.release.cap_units) &&
        var.wallet_recovery.release.cap_units >= 1 &&
        var.wallet_recovery.release.cap_units <= 1e8
      )) &&
      length(distinct(var.wallet_recovery.private_cidrs)) == 2 &&
      length(distinct([for cidr in var.wallet_recovery.private_cidrs :
        try(split("/", cidr)[1], "")
      ])) == 1 &&
      alltrue([for cidr in var.wallet_recovery.private_cidrs : try(
        contains(["24", "26"], split("/", cidr)[1]) && can(cidrnetmask(cidr)) &&
        "${cidrhost(cidr, 0)}/${split("/", cidr)[1]}" == cidr, false
      )]) &&
      can(regex("^[A-Za-z0-9_+.-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$", var.wallet_recovery.sender)) &&
      (var.wallet_recovery.test_recipient == null || can(regex(
        "^[A-Za-z0-9_+.-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$", var.wallet_recovery.test_recipient
      ))) &&
      can(regex("^arn:aws:iam::${var.account_id}:(role|user)/[\\w+=,.@/-]+$",
        var.wallet_recovery.key_admin_arn
      )) && !startswith(var.wallet_recovery.key_admin_arn, local.workload_role_prefix)
    )
    error_message = join("", [
      "Use an active run, two distinct aligned IPv4 /24s or /26s, a mailbox and a separate ",
      "key admin.",
    ])
  }

  validation {
    condition = var.wallet_recovery == null ? true : (
      !var.wallet_recovery.demo_inbox || can(regex(join("", [
        "^[A-Za-z0-9_+.-]+@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.",
        replace(var.rp_hostname, ".", "\\."), "$",
      ]), coalesce(var.wallet_recovery.test_recipient, var.wallet_recovery.sender)))
    )
    error_message = join("", [
      "demo_inbox needs its mailbox (test_recipient, or the sender without one) on a lowercase ",
      "direct subdomain of the RP.",
    ])
  }
}

locals {
  authority_count       = var.wallet_recovery == null ? 0 : 1
  authority_name        = "${var.run_id}-wallet-recovery"
  workload_role_prefix  = "arn:aws:iam::${var.account_id}:role${local.role_path}"
  authority_db_username = "recovery_service"
  authority_fence_key   = "wallet-recovery"
  # Automated RDS backups, in days. This root deploys only the Stockholm demo (rp_hostname is
  # pinned), whose free-plan account refuses more than 1 (FreeTierRestrictionError). Keep it
  # nonzero: 0 would disable automated backups and point-in-time restore of the journal.
  authority_backup_retention_days = 1
}

resource "aws_subnet" "authority" {
  count                   = 2 * local.authority_count
  vpc_id                  = var.vpc_id
  cidr_block              = var.wallet_recovery.private_cidrs[count.index]
  map_public_ip_on_launch = false
  availability_zone = [
    data.aws_subnet.host[0].availability_zone, data.aws_subnet.restore[0].availability_zone,
  ][count.index]
  tags = { Name = "${local.authority_name}-${count.index}" }
}

# Egress only: SSM, SDK calls, chain RPC and the same HTTPS image/source build as the app host.
resource "aws_eip" "authority_nat" {
  count  = local.authority_count
  domain = "vpc"
  tags   = { Name = "${local.authority_name}-nat" }
}

resource "aws_nat_gateway" "authority" {
  count         = local.authority_count
  allocation_id = aws_eip.authority_nat[0].id
  subnet_id     = data.aws_subnet.host[0].id
  depends_on    = [data.aws_route_table.host]
}

resource "aws_route_table" "authority" {
  count  = local.authority_count
  vpc_id = var.vpc_id

  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.authority[0].id
  }
}

resource "aws_route_table_association" "authority" {
  count          = 2 * local.authority_count
  subnet_id      = aws_subnet.authority[count.index].id
  route_table_id = aws_route_table.authority[0].id
}

resource "aws_security_group" "authority_db" {
  count       = local.authority_count
  name        = "${local.authority_name}-db"
  description = "PostgreSQL only from wallet recovery"
  vpc_id      = var.vpc_id
  egress      = []
}

resource "aws_security_group" "authority" {
  count       = local.authority_count
  name        = local.authority_name
  description = "Private mTLS backend for the existing proxy"
  vpc_id      = var.vpc_id

  ingress {
    protocol         = "tcp"
    from_port        = 443
    to_port          = 443
    security_groups  = [aws_security_group.host[0].id]
    cidr_blocks      = []
    ipv6_cidr_blocks = []
    prefix_list_ids  = []
    self             = false
  }

  egress {
    protocol    = "tcp"
    from_port   = 443
    to_port     = 443
    cidr_blocks = ["0.0.0.0/0"]
  }

  egress {
    protocol        = "tcp"
    from_port       = 9443
    to_port         = 9443
    security_groups = [aws_security_group.ledger_bridge[0].id]
  }

  egress {
    protocol        = "tcp"
    from_port       = 5432
    to_port         = 5432
    security_groups = [aws_security_group.authority_db[0].id]
  }
}

resource "aws_vpc_security_group_ingress_rule" "authority_db" {
  count                        = local.authority_count
  security_group_id            = aws_security_group.authority_db[0].id
  referenced_security_group_id = aws_security_group.authority[0].id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
}

# Separate interface: never mix managed inline public-host rules with an extra ingress rule.
resource "aws_security_group" "ledger_bridge" {
  count       = local.authority_count
  name        = "${local.authority_name}-ledger"
  description = "Pinned reverse recovery bridge only"
  vpc_id      = var.vpc_id
  egress      = []
}

resource "aws_vpc_security_group_ingress_rule" "ledger_bridge" {
  count                        = local.authority_count
  security_group_id            = aws_security_group.ledger_bridge[0].id
  referenced_security_group_id = aws_security_group.authority[0].id
  ip_protocol                  = "tcp"
  from_port                    = 9443
  to_port                      = 9443
}

resource "aws_network_interface" "ledger_bridge" {
  count           = local.authority_count
  subnet_id       = var.subnet_id
  security_groups = [aws_security_group.ledger_bridge[0].id]

  attachment {
    instance     = aws_instance.host[0].id
    device_index = 1
  }
}

resource "aws_db_subnet_group" "authority" {
  count      = local.authority_count
  name       = local.authority_name
  subnet_ids = aws_subnet.authority[*].id
}

resource "aws_db_instance" "authority" {
  count                               = local.authority_count
  identifier                          = local.authority_name
  engine                              = "postgres"
  port                                = 5432
  engine_version                      = "17"
  instance_class                      = "db.t4g.micro"
  allocated_storage                   = 20
  max_allocated_storage               = 100
  storage_type                        = "gp3"
  storage_encrypted                   = true
  db_name                             = "demousd_recovery"
  username                            = "recovery_admin"
  manage_master_user_password         = true
  iam_database_authentication_enabled = true
  db_subnet_group_name                = aws_db_subnet_group.authority[0].name
  vpc_security_group_ids              = [aws_security_group.authority_db[0].id]
  publicly_accessible                 = false
  backup_retention_period             = local.authority_backup_retention_days
  deletion_protection                 = true
  skip_final_snapshot                 = false
  final_snapshot_identifier           = "${local.authority_name}-final"
  copy_tags_to_snapshot               = true
}

resource "aws_iam_role" "authority" {
  count              = local.authority_count
  name               = local.authority_name
  path               = local.role_path
  assume_role_policy = local.ec2_trust
}

resource "aws_iam_instance_profile" "authority" {
  count = local.authority_count
  name  = local.authority_name
  path  = local.role_path
  role  = aws_iam_role.authority[0].name
}

resource "aws_instance" "authority" {
  count                       = local.authority_count
  ami                         = data.aws_ami.reviewed[0].id
  instance_type               = var.instance_type
  subnet_id                   = aws_subnet.authority[0].id
  associate_public_ip_address = false
  vpc_security_group_ids      = [aws_security_group.authority[0].id]
  iam_instance_profile        = aws_iam_instance_profile.authority[0].name
  tags                        = { Name = local.authority_name }

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
    http_protocol_ipv6          = "disabled"
    instance_metadata_tags      = "disabled"
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = 32
    encrypted             = true
    delete_on_termination = true
  }

  # SSM Agent fetches role credentials and registers once at boot, then backs off. Launch only
  # after the role can register: the instance-bound grants below need this instance's ARN.
  depends_on = [aws_route_table_association.authority, aws_iam_role_policy.authority_session]
}

# Only the agent's registration and session channels. Independent of the instance ARN, the DB
# and the fence table, so it exists before launch; every data grant stays instance-bound below.
resource "aws_iam_role_policy" "authority_session" {
  count = local.authority_count
  name  = "wallet-recovery-session"
  role  = aws_iam_role.authority[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "ReceiveSourceOverSSM"
      Effect    = "Allow"
      Action    = local.session_actions
      Resource  = "*"
      Condition = local.regional
    }]
  })
}

# This is not the archive encryption key. Never delegate data access or grant creation to IAM.
# Bind even already-issued instance credentials to the current host; restored/replaced instances
# don't inherit signing permission just by obtaining the same role. No alias selects the key.
resource "aws_kms_key" "authority" {
  count                    = local.authority_count
  description              = "${var.run_id} wallet recovery authority"
  key_usage                = "SIGN_VERIFY"
  customer_master_key_spec = "ECC_SECG_P256K1"
  deletion_window_in_days  = 30
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "ManageOneKey"
        Effect    = "Allow"
        Principal = { AWS = var.wallet_recovery.key_admin_arn }
        Action = [
          "kms:CancelKeyDeletion", "kms:DescribeKey", "kms:DisableKey", "kms:EnableKey",
          "kms:GetKeyPolicy", "kms:GetKeyRotationStatus", "kms:ListKeyPolicies",
          "kms:ListResourceTags", "kms:PutKeyPolicy", "kms:ScheduleKeyDeletion",
          "kms:TagResource", "kms:UntagResource", "kms:UpdateKeyDescription",
        ]
        Resource = "*"
      },
      {
        Sid       = "NoGrants"
        Effect    = "Deny"
        Principal = "*"
        Action    = "kms:CreateGrant"
        Resource  = "*"
      },
      {
        Sid       = "OnlyAuthorityRole"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["kms:GetPublicKey", "kms:Sign"]
        Resource  = "*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = aws_iam_role.authority[0].arn } }
      },
      {
        Sid       = "OnlyCurrentInstance"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["kms:GetPublicKey", "kms:Sign"]
        Resource  = "*"
        Condition = { ArnNotEquals = { "ec2:SourceInstanceARN" = aws_instance.authority[0].arn } }
      },
      {
        Sid       = "PinPublicKey"
        Effect    = "Allow"
        Principal = { AWS = aws_iam_role.authority[0].arn }
        Action    = "kms:GetPublicKey"
        Resource  = "*"
      },
      {
        Sid       = "SignOnlyDigests"
        Effect    = "Allow"
        Principal = { AWS = aws_iam_role.authority[0].arn }
        Action    = "kms:Sign"
        Resource  = "*"
        Condition = {
          StringEquals = { "kms:MessageType" = "DIGEST", "kms:SigningAlgorithm" = "ECDSA_SHA_256" }
        }
      },
    ]
  })

  lifecycle {
    prevent_destroy = true
    precondition {
      condition = !contains([
        aws_iam_role.writer[0].arn, aws_iam_role.reader.arn,
      ], var.wallet_recovery.key_admin_arn)
      error_message = "A diagnostic role must not administer signing."
    }
  }
}

# An external, strongly consistent CAS cursor, independent of PostgreSQL backups. The protocol
# advances the DB's last committed revision before committing a mutation or releasing a signature.
# Never bootstrap a missing row from a restored DB, or overwrite a live cursor on a later deploy.
resource "aws_dynamodb_table" "authority" {
  count                       = local.authority_count
  name                        = local.authority_name
  hash_key                    = "scope"
  billing_mode                = "PAY_PER_REQUEST"
  deletion_protection_enabled = true

  attribute {
    name = "scope"
    type = "S"
  }

  server_side_encryption {
    enabled = true
  }

  point_in_time_recovery {
    enabled = true
  }
}

resource "aws_dynamodb_table_item" "authority" {
  count      = local.authority_count
  table_name = aws_dynamodb_table.authority[0].name
  hash_key   = aws_dynamodb_table.authority[0].hash_key
  item = jsonencode({
    scope      = { S = local.authority_fence_key }
    generation = { N = "1" }
    revision   = { N = "0" }
    db_id      = { S = aws_db_instance.authority[0].resource_id }
  })

  lifecycle {
    ignore_changes  = [item]
    prevent_destroy = true
  }
}

resource "aws_iam_role_policy" "authority" {
  count = local.authority_count
  name  = "wallet-recovery"
  role  = aws_iam_role.authority[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "ConnectOnlyToRecovery"
        Effect = "Allow"
        Action = "rds-db:connect"
        Resource = join("", [
          "arn:aws:rds-db:${local.region}:${var.account_id}:dbuser:",
          "${aws_db_instance.authority[0].resource_id}/${local.authority_db_username}",
        ])
        Condition = { ArnEquals = { "ec2:SourceInstanceARN" = aws_instance.authority[0].arn } }
      },
      # In the SES sandbox SendEmail is also authorized against each recipient's identity, so the
      # restricted E2E lane names its one verified mailbox too. The conditions still pin both.
      {
        Sid    = "SendFromOneVerifiedMailbox"
        Effect = "Allow"
        Action = "ses:SendEmail"
        # A notice also names its configuration set (recovery-delivery.tf), a separate resource.
        # A bootstrapped demo sends from and to one mailbox: name its identity once.
        Resource = concat([
          for mailbox in distinct(compact([
            var.wallet_recovery.sender, var.wallet_recovery.test_recipient,
          ])) : "arn:aws:ses:${local.region}:${var.account_id}:identity/${mailbox}"
        ], [local.notice_set_arn])
        Condition = merge({
          StringEquals = { "ses:FromAddress" = var.wallet_recovery.sender }
          ArnEquals    = { "ec2:SourceInstanceARN" = aws_instance.authority[0].arn }
          }, var.wallet_recovery.test_recipient == null ? {} : {
          "ForAllValues:StringEquals" = { "ses:Recipients" = var.wallet_recovery.test_recipient }
          Null                        = { "ses:Recipients" = "false" }
        })
      },
      {
        Sid      = "AdvanceExternalFence"
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:UpdateItem"]
        Resource = aws_dynamodb_table.authority[0].arn
        Condition = {
          "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = [local.authority_fence_key] }
          ArnEquals                   = { "ec2:SourceInstanceARN" = aws_instance.authority[0].arn }
        }
      },
    ]
  })

  # An existing run moves the session statement here in place: grant it first, so a registered
  # agent never loses its channel between the two policy writes.
  depends_on = [aws_iam_role_policy.authority_session]
}

# An additive allow on some other identity policy must not let the app host become an operator
# (PassRole, SSM RunCommand/StartSession, editing policies or controlling the recovery instance).
# Query only the verified sending identity, including its current configuration-set state.
resource "aws_iam_role_policy" "authority_sender_identity" {
  count = local.authority_count
  name  = "verify-wallet-recovery-sender"
  role  = aws_iam_role.authority[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = "ses:GetEmailIdentity"
      Resource = join("", [
        "arn:aws:ses:${local.region}:${var.account_id}:",
        "identity/${var.wallet_recovery.sender}",
      ])
      Condition = { ArnEquals = { "ec2:SourceInstanceARN" = aws_instance.authority[0].arn } }
    }]
  })
}

# The fee sponsor uses a chain key in the app, not another AWS principal. Keep its fixed-version
# pool-broker invocation and the existing diagnostic session; neither can assume recovery.
resource "aws_iam_role_policy" "host_guard" {
  count = local.authority_count
  role  = aws_iam_role.host[0].id
  name  = "isolate-wallet-recovery"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Deny"
        NotAction = concat(local.session_actions, [
          "ec2:DescribeVolumes", "secretsmanager:GetSecretValue", "sts:AssumeRole",
          "lambda:InvokeFunction",
        ])
        Resource = "*"
      },
      {
        Effect      = "Deny"
        Action      = "sts:AssumeRole"
        NotResource = aws_iam_role.writer[0].arn
      },
      {
        Effect      = "Deny"
        Action      = "secretsmanager:GetSecretValue"
        NotResource = values(var.secret_arns)
      },
      {
        Effect = "Deny"
        Action = "lambda:InvokeFunction"
        NotResource = join("", [
          "arn:aws:lambda:${local.region}:${var.account_id}:function:",
          "${var.run_id}-pool-broker:*",
        ])
      },
    ]
  })
}

# AssumeRole starts a new session without the host guard. Bound the only reachable role too,
# including same-account resource-policy grants that need no identity-policy allow.
resource "aws_iam_role_policy" "writer_guard" {
  count = local.authority_count
  role  = aws_iam_role.writer[0].id
  name  = "isolate-wallet-recovery"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Deny"
      NotAction = ["logs:PutLogEvents", "kms:GenerateDataKey", "kms:Encrypt"]
      Resource  = "*"
    }]
  })
}

output "wallet_recovery" {
  description = "Private deployment coordinates, never a master password, IAM token or signer pin."
  value = var.wallet_recovery == null ? null : {
    instance_id       = aws_instance.authority[0].id
    private_ip        = aws_instance.authority[0].private_ip
    bridge_ip         = aws_network_interface.ledger_bridge[0].private_ip
    release           = var.wallet_recovery.release
    role_arn          = aws_iam_role.authority[0].arn
    master_secret_arn = one(aws_db_instance.authority[0].master_user_secret[*].secret_arn)
    test_recipient    = var.wallet_recovery.test_recipient
    private_cidrs     = aws_subnet.authority[*].cidr_block
    key_admin_arn     = var.wallet_recovery.key_admin_arn
    demo_inbox        = local.inbox_output
    # deploy.sh probes that neither host can publish to this topic or inject into the queue.
    delivery_topic_arn = aws_sns_topic.authority_delivery[0].arn
    env = {
      AWS_REGION                     = local.region
      RP_ID                          = var.rp_hostname
      ORIGIN                         = "https://${var.rp_hostname}"
      RECOVERY_KMS_KEY_ARN           = aws_kms_key.authority[0].arn
      RECOVERY_PERIOD_SECONDS        = tostring(var.wallet_recovery.recovery_period_seconds)
      RECOVERY_SES_FROM              = var.wallet_recovery.sender
      RECOVERY_SES_CONFIGURATION_SET = local.notice_set
      RECOVERY_DELIVERY_QUEUE_URL    = local.delivery_queue_url
      RECOVERY_FENCE_TABLE           = aws_dynamodb_table.authority[0].name
      RECOVERY_DB_RESOURCE_ID        = aws_db_instance.authority[0].resource_id
      PGHOST                         = aws_db_instance.authority[0].address
      PGPORT                         = "5432"
      PGDATABASE                     = aws_db_instance.authority[0].db_name
      PGUSER                         = local.authority_db_username
      PGSSLMODE                      = "verify-full"
      PGSSLROOTCERT                  = "/etc/recovery/rds-ca.pem"
    }
  }
}
