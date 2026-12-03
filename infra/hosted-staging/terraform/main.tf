# One disposable hosted run in eu-north-1. Every name is derived from run_id except the two
# diagnostic roles and log group, whose exact names the shipped collector requires.
locals {
  region        = "eu-north-1"
  active        = var.phase == "active"
  host_count    = local.active ? 1 : 0
  restore_count = local.active && var.enable_restore_host ? 1 : 0
  role_path     = "/demousd-staging/" # the path observe sweeps for run roles and profiles
  secret_prefix = "demousd/staging/${var.run_id}"
  secret_roles  = toset(["bootstrap", "migrator", "service", "admin", "issuer", "sponsor"])
  bucket        = "${var.run_id}-recovery"

  # Only T-series instances take a CPU credit setting; c7i-flex.large is not burstable.
  credit_specifications = startswith(var.instance_type, "t3.") ? [{ cpu_credits = "standard" }] : []

  log_group     = "/demousd/diagnostics"
  log_stream    = "structured"
  log_group_arn = "arn:aws:logs:${local.region}:${var.account_id}:log-group:${local.log_group}"
  writer_role   = "demousd-diagnostic-writer-${local.region}"
  reader_role   = "demousd-diagnostic-reader-${local.region}"

  tls      = { Bool = { "aws:SecureTransport" = "true" } }
  regional = { StringEquals = { "aws:RequestedRegion" = local.region } }
  via_s3   = { StringEquals = { "kms:ViaService" = "s3.${local.region}.amazonaws.com" } }

  session_actions = [
    "ssm:UpdateInstanceInformation",
    "ssmmessages:CreateControlChannel",
    "ssmmessages:CreateDataChannel",
    "ssmmessages:OpenControlChannel",
    "ssmmessages:OpenDataChannel",
  ]

  # Exactly the read guards ops/s3-recovery/storage.py performs before every PUT or GET.
  bucket_guards = [
    "s3:GetBucketLocation",
    "s3:GetBucketObjectLockConfiguration",
    "s3:GetBucketOwnershipControls",
    "s3:GetBucketPolicyStatus",
    "s3:GetBucketPublicAccessBlock",
    "s3:GetBucketVersioning",
  ]

  ec2_trust = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ec2.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })

  https_ipv4 = [{
    description      = "IPv4 HTTPS"
    protocol         = "tcp"
    from_port        = 443
    to_port          = 443
    cidr_blocks      = ["0.0.0.0/0"]
    ipv6_cidr_blocks = []
    prefix_list_ids  = []
    security_groups  = []
    self             = false
  }]
}
