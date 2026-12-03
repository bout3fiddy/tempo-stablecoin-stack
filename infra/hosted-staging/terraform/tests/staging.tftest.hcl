# Offline plan assertions with a mock provider: no credentials, backend, network or apply.
mock_provider "aws" {
  override_during = plan

  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }

  mock_data "aws_subnet" {
    defaults = {
      vpc_id                          = "vpc-00000000000000001"
      owner_id                        = "111111111111"
      availability_zone               = "eu-north-1a"
      assign_ipv6_address_on_creation = false
      ipv6_native                     = false
    }
  }

  mock_data "aws_route_table" {
    defaults = { routes = [{ cidr_block = "0.0.0.0/0", gateway_id = "igw-12345678" }] }
  }

  mock_data "aws_ami" {
    defaults = {
      id                    = "ami-00000000000000001"
      owner_id              = "222222222222"
      state                 = "available"
      architecture          = "x86_64"
      ena_support           = true
      virtualization_type   = "hvm"
      root_device_type      = "ebs"
      platform_details      = "Linux/UNIX"
      block_device_mappings = [{ device_name = "/dev/xvda" }]
    }
  }

  mock_resource "aws_eip" {
    defaults = { id = "eipalloc-0000000000000000d", public_ip = "192.0.2.1" }
  }

  mock_resource "aws_instance" {
    defaults = { id = "i-0000000000000000a" }
  }

  mock_resource "aws_security_group" {
    defaults = { id = "sg-0000000000000000b" }
  }

  mock_resource "aws_ebs_volume" {
    defaults = {
      id         = "vol-0000000000000000c"
      kms_key_id = "arn:aws:kms:eu-north-1:111111111111:key/00000000-0000-4000-8000-0000000000e5"
    }
  }

  mock_resource "aws_s3_bucket" {
    defaults = {
      id  = "demousd-staging-0123456789abcdef-recovery"
      arn = "arn:aws:s3:::demousd-staging-0123456789abcdef-recovery"
    }
  }

  mock_resource "aws_cloudwatch_log_stream" {
    defaults = { id = "structured" }
  }
}

# Each referenced role and key gets a distinct known ARN, so wrong wiring fails instead of
# comparing unknown or identical mock values. File-level override_resource blocks do not inherit
# the mock provider's override_during; they default to apply, which leaves computed values unknown
# in a plan, so each sets override_during = plan. Data sources are read during plan, so their
# override values are already known; override_data sets it only for uniformity.
override_data {
  target          = data.aws_subnet.restore
  override_during = plan
  values = {
    vpc_id                          = "vpc-00000000000000001"
    owner_id                        = "111111111111"
    availability_zone               = "eu-north-1b"
    assign_ipv6_address_on_creation = false
    ipv6_native                     = false
  }
}

# A valid run snapshot: completed, encrypted, tagged and cut from the mocked run ledger.
override_data {
  target          = data.aws_ebs_snapshot.restore
  override_during = plan
  values = {
    snapshot_id = "snap-0000000000000000e"
    owner_id    = "111111111111"
    state       = "completed"
    encrypted   = true
    tags        = { RunId = "demousd-staging-0123456789abcdef" }
    volume_id   = "vol-0000000000000000c"
    kms_key_id  = "arn:aws:kms:eu-north-1:111111111111:key/00000000-0000-4000-8000-0000000000e5"
  }
}

override_resource {
  target          = aws_iam_role.host
  override_during = plan
  values = {
    arn = "arn:aws:iam::111111111111:role/demousd-staging/demousd-staging-0123456789abcdef-host"
  }
}

override_resource {
  target          = aws_iam_role.writer
  override_during = plan
  values          = { arn = "arn:aws:iam::111111111111:role/demousd-diagnostic-writer-eu-north-1" }
}

override_resource {
  target          = aws_iam_role.reader
  override_during = plan
  values          = { arn = "arn:aws:iam::111111111111:role/demousd-diagnostic-reader-eu-north-1" }
}

override_resource {
  target          = aws_iam_instance_profile.host
  override_during = plan
  values          = { name = "demousd-staging-0123456789abcdef-host" }
}

override_resource {
  target          = aws_iam_instance_profile.restore
  override_during = plan
  values          = { name = "demousd-staging-0123456789abcdef-restore" }
}

override_resource {
  target          = aws_kms_key.logs
  override_during = plan
  values = {
    arn = "arn:aws:kms:eu-north-1:111111111111:key/00000000-0000-4000-8000-000000000001"
  }
}

override_resource {
  target          = aws_kms_key.recovery
  override_during = plan
  values = {
    arn = "arn:aws:kms:eu-north-1:111111111111:key/00000000-0000-4000-8000-000000000002"
  }
}

variables {
  account_id         = "111111111111"
  run_id             = "demousd-staging-0123456789abcdef"
  phase              = "active"
  vpc_id             = "vpc-00000000000000001"
  subnet_id          = "subnet-00000000000000001"
  restore_subnet_id  = "subnet-00000000000000002"
  rp_hostname        = "demousd.example"
  ami_id             = "ami-00000000000000001"
  ami_owner_id       = "222222222222"
  support_role_arn   = "arn:aws:iam::111111111111:role/support"
  log_retention_days = 60
  source_revision    = "0123456789abcdef0123456789abcdef01234567"
  approval_refs = {
    cloudRelease   = "EXAMPLE-cloud-release-ticket"
    custody        = "EXAMPLE-custody-ticket"
    sponsorBacking = "EXAMPLE-sponsor-backing-ticket"
  }
  secret_arns = {
    for role, suffix in {
      bootstrap = "ABC123", migrator = "DEF456", service = "GHI789",
      admin     = "JKL012", issuer = "MNO345", sponsor = "PQR678",
    } :
    role => format("%s/%s/%s-%s", "arn:aws:secretsmanager:eu-north-1:111111111111:secret:demousd",
    "staging/demousd-staging-0123456789abcdef", role, suffix)
  }
}

run "closed_active_host" {
  command = plan

  assert {
    condition = (
      length(aws_instance.host) == 1 && length(aws_security_group.host) == 1 &&
      length(aws_security_group.host[0].ingress) == 0 &&
      length(aws_security_group.host[0].egress) == 1 &&
      alltrue([for r in aws_security_group.host[0].egress :
        r.protocol == "tcp" && r.from_port == 443 && r.to_port == 443 &&
        toset(r.cidr_blocks) == toset(["0.0.0.0/0"]) && length(r.ipv6_cidr_blocks) == 0
      ])
    )
    error_message = "The active host starts with no inbound rule and outbound HTTPS only."
  }

  assert {
    condition = (
      !aws_instance.host[0].associate_public_ip_address &&
      aws_instance.host[0].subnet_id == var.subnet_id &&
      aws_instance.host[0].iam_instance_profile == "demousd-staging-0123456789abcdef-host" &&
      one(aws_instance.host[0].metadata_options).http_tokens == "required" &&
      one(aws_instance.host[0].metadata_options).http_put_response_hop_limit == 1 &&
      one(aws_instance.host[0].metadata_options).instance_metadata_tags == "disabled" &&
      one(aws_instance.host[0].root_block_device).encrypted
    )
    error_message = "No public launch IP or foreign subnet/profile; IMDSv2 hop limit one."
  }

  assert {
    condition = (
      aws_ebs_volume.ledger[0].encrypted && aws_ebs_volume.ledger[0].final_snapshot &&
      aws_ebs_volume.ledger[0].availability_zone == "eu-north-1a" &&
      aws_volume_attachment.ledger[0].volume_id == "vol-0000000000000000c" &&
      aws_volume_attachment.ledger[0].instance_id == "i-0000000000000000a" &&
      !aws_volume_attachment.ledger[0].force_detach
    )
    error_message = "A fresh encrypted run ledger with the final_snapshot backstop."
  }

  assert {
    condition = (
      output.inventory.schema == "demousd-hosted-staging-state-v3" &&
      output.inventory.ledger_volume_ids == ["vol-0000000000000000c"] &&
      length(output.inventory.restore_volume_ids) == 0 &&
      output.inventory.ledger_kms_key_arns ==
      ["arn:aws:kms:eu-north-1:111111111111:key/00000000-0000-4000-8000-0000000000e5"] &&
      output.inventory.instance_profile_names == [
        "demousd-staging-0123456789abcdef-host", "demousd-staging-0123456789abcdef-backup",
      ] &&
      output.inventory.source_revision == var.source_revision &&
      output.inventory.approval_refs == var.approval_refs &&
      output.inventory.log_retention_days == 60 &&
      output.restore_target == null
    )
    error_message = "The inventory names the ledger, its EBS key, profiles, source and approvals."
  }

  assert {
    condition = (
      aws_eip_association.host[0].allocation_id == "eipalloc-0000000000000000d" &&
      aws_eip_association.host[0].instance_id == "i-0000000000000000a" &&
      !aws_eip_association.host[0].allow_reassociation &&
      output.inventory.allocation_ids == ["eipalloc-0000000000000000d"] &&
      output.inventory.rp_public_ips == ["192.0.2.1"] &&
      output.inventory.rp_hostname == "demousd.example" &&
      output.origin == "https://demousd.example"
    )
    error_message = "The run EIP backs the exact apex handoff; DNS itself stays with the user."
  }

  assert {
    condition = (
      length(aws_instance.restore) == 0 && length(aws_ebs_volume.restore) == 0 &&
      length(aws_iam_role.restore) == 0 && length(aws_security_group.restore) == 0
    )
    error_message = "The restore host is opt-in."
  }
}

run "https_opt_in" {
  command = plan

  variables {
    enable_https_ingress = true
  }

  assert {
    condition = (
      length(aws_security_group.host[0].ingress) == 1 &&
      alltrue([for r in aws_security_group.host[0].ingress :
        r.protocol == "tcp" && r.from_port == 443 && r.to_port == 443 &&
        toset(r.cidr_blocks) == toset(["0.0.0.0/0"]) && length(r.ipv6_cidr_blocks) == 0 &&
        length(r.security_groups) == 0 && length(r.prefix_list_ids) == 0
      ])
    )
    error_message = "Only public IPv4 TCP 443 may open."
  }
}

run "runtime_authority" {
  command = plan

  assert {
    condition = (
      jsondecode(aws_iam_role.host[0].assume_role_policy).Statement == [{
        Effect    = "Allow"
        Principal = { Service = "ec2.amazonaws.com" }
        Action    = "sts:AssumeRole"
      }] &&
      aws_iam_role.host[0].path == "/demousd-staging/"
    )
    error_message = "Only EC2 may assume the run host role."
  }

  assert {
    condition = (
      jsondecode(aws_iam_role_policy.runtime[0].policy).Statement[0].Resource ==
      [for role in sort(keys(var.secret_arns)) : var.secret_arns[role]] &&
      jsondecode(aws_iam_role_policy.runtime[0].policy).Statement[0].Action ==
      "secretsmanager:GetSecretValue" &&
      jsondecode(aws_iam_role_policy.runtime[0].policy).Statement[1].Action == [
        "ec2:DescribeVolumes",
        "ssm:UpdateInstanceInformation",
        "ssmmessages:CreateControlChannel",
        "ssmmessages:CreateDataChannel",
        "ssmmessages:OpenControlChannel",
        "ssmmessages:OpenDataChannel",
      ] &&
      jsondecode(aws_iam_role_policy.runtime[0].policy).Statement[2].Resource ==
      "arn:aws:iam::111111111111:role/demousd-diagnostic-writer-eu-north-1" &&
      length(jsondecode(aws_iam_role_policy.runtime[0].policy).Statement) == 3
    )
    error_message = "Runtime reads six exact run secrets, opens SSM and assumes only the writer."
  }

  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.backup[0].policy).Statement :
      alltrue([for a in flatten([s.Action]) :
        !startswith(a, "secretsmanager:") && !contains(["s3:GetObject", "s3:GetObjectVersion",
        "s3:DeleteObject", "s3:DeleteObjectVersion", "kms:Decrypt"], a)
      ])
    ])
    error_message = "The backup writer cannot read secrets, read archives, delete or decrypt."
  }
}

run "diagnostics_contract" {
  command = plan

  assert {
    condition = (
      aws_cloudwatch_log_group.diagnostics.name == "/demousd/diagnostics" &&
      aws_cloudwatch_log_group.diagnostics.retention_in_days == 60 &&
      aws_cloudwatch_log_group.diagnostics.kms_key_id ==
      "arn:aws:kms:eu-north-1:111111111111:key/00000000-0000-4000-8000-000000000001" &&
      !aws_cloudwatch_log_group.diagnostics.skip_destroy &&
      aws_cloudwatch_log_stream.structured.name == "structured"
    )
    error_message = "The run owns the collector's exact encrypted group and stream."
  }

  assert {
    condition = (
      jsondecode(aws_iam_role.writer[0].assume_role_policy).Statement[0].Principal.AWS ==
      "arn:aws:iam::111111111111:role/demousd-staging/demousd-staging-0123456789abcdef-host" &&
      jsondecode(aws_iam_role.reader.assume_role_policy).Statement[0].Principal.AWS ==
      var.support_role_arn
    )
    error_message = "Only the host assumes the writer; only the support role assumes the reader."
  }

  assert {
    condition = output.collector_env == join("", [
      "DIAG_REGION=eu-north-1\n",
      "DIAG_ACCOUNT=111111111111\n",
      "DIAG_GROUP_ARN=arn:aws:logs:eu-north-1:111111111111:log-group:/demousd/diagnostics\n",
      "DIAG_WRITER_ARN=arn:aws:iam::111111111111:role/demousd-diagnostic-writer-eu-north-1\n",
    ])
    error_message = "collector_env must match deploy/observability/collector/aws.mjs exactly."
  }
}

run "recovery_store" {
  command = plan

  assert {
    condition = (
      aws_s3_bucket.recovery.bucket == "demousd-staging-0123456789abcdef-recovery" &&
      aws_s3_bucket.recovery.object_lock_enabled && !aws_s3_bucket.recovery.force_destroy &&
      one(aws_s3_bucket_versioning.recovery.versioning_configuration).status == "Enabled" &&
      one(one(aws_s3_bucket_object_lock_configuration.recovery.rule).default_retention).mode ==
      "COMPLIANCE" &&
      one(one(aws_s3_bucket_object_lock_configuration.recovery.rule).default_retention).days ==
      35 &&
      one(aws_s3_bucket_ownership_controls.recovery.rule).object_ownership ==
      "BucketOwnerEnforced"
    )
    error_message = "Recovery uses a versioned, COMPLIANCE-locked, owner-enforced run bucket."
  }

  assert {
    condition = (
      aws_s3_bucket_public_access_block.recovery.block_public_acls &&
      aws_s3_bucket_public_access_block.recovery.block_public_policy &&
      aws_s3_bucket_public_access_block.recovery.ignore_public_acls &&
      aws_s3_bucket_public_access_block.recovery.restrict_public_buckets &&
      one(one(aws_s3_bucket_server_side_encryption_configuration.recovery.rule)
      .apply_server_side_encryption_by_default).kms_master_key_id ==
      "arn:aws:kms:eu-north-1:111111111111:key/00000000-0000-4000-8000-000000000002"
    )
    error_message = "Recovery objects are private and encrypted with the run recovery key."
  }

  assert {
    condition = (
      output.recovery_target.bucket == "demousd-staging-0123456789abcdef-recovery" &&
      output.recovery_target.source_volume == "vol-0000000000000000c" &&
      output.recovery_target.source_az == "eu-north-1a" &&
      output.host_env == join("", [
        "AWS_REGION=eu-north-1\n",
        "EBS_VOLUME_ID=vol-0000000000000000c\n",
        "SECRET_PREFIX=demousd/staging/demousd-staging-0123456789abcdef\n",
      ])
    )
    error_message = "Host and recovery handoff values must name this run's volume and prefix."
  }
}

run "isolated_restore_host" {
  command = plan

  variables {
    enable_restore_host = true
    restore_snapshot_id = "snap-0000000000000000e"
  }

  assert {
    condition = (
      length(aws_instance.restore) == 1 &&
      aws_instance.restore[0].subnet_id == var.restore_subnet_id &&
      aws_instance.restore[0].iam_instance_profile == "demousd-staging-0123456789abcdef-restore" &&
      length(aws_security_group.restore[0].ingress) == 0 &&
      aws_ebs_volume.restore[0].availability_zone == "eu-north-1b" &&
      aws_ebs_volume.restore[0].snapshot_id == "snap-0000000000000000e" &&
      aws_ebs_volume.restore[0].encrypted && !aws_ebs_volume.restore[0].final_snapshot &&
      output.restore_target.snapshot_id == "snap-0000000000000000e" &&
      output.restore_target.az == "eu-north-1b"
    )
    error_message = "The validated clone lives on a separate AZ B host with no ingress."
  }

  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.restore[0].policy).Statement :
      alltrue([for a in flatten([s.Action]) :
        !startswith(a, "secretsmanager:") && !startswith(a, "sts:") &&
        !contains(["s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion"], a)
      ])
    ])
    error_message = "The restore reader gets no secrets, writes, deletes or role assumption."
  }
}

run "retired_keeps_only_retention" {
  command = plan

  variables {
    phase                = "retired"
    enable_https_ingress = true
    enable_restore_host  = true
  }

  assert {
    condition = (
      length(aws_instance.host) == 0 && length(aws_instance.restore) == 0 &&
      length(aws_ebs_volume.ledger) == 0 && length(aws_ebs_volume.restore) == 0 &&
      length(aws_eip.rp) == 0 && length(output.inventory.rp_public_ips) == 0 &&
      length(aws_security_group.host) == 0 && length(aws_iam_role.host) == 0 &&
      length(aws_iam_role.backup) == 0 && length(aws_iam_role.writer) == 0 &&
      output.host_env == null && output.collector_env == null &&
      output.restore_target == null && output.recovery_target == null
    )
    error_message = "Retirement removes compute, ledger, IP, ingress and every EC2 duty."
  }

  assert {
    condition = (
      length(data.aws_ami.reviewed) == 0 && length(data.aws_subnet.host) == 0 &&
      length(data.aws_subnet.restore) == 0 && length(data.aws_route_table.host) == 0 &&
      length(data.aws_route_table.restore) == 0 && length(data.aws_ebs_snapshot.restore) == 0
    )
    error_message = "Retired drift and destroy plans must not depend on external lookups."
  }

  assert {
    condition = (
      aws_cloudwatch_log_group.diagnostics.name == "/demousd/diagnostics" &&
      aws_s3_bucket.recovery.bucket == "demousd-staging-0123456789abcdef-recovery" &&
      aws_iam_role.reader.name == "demousd-diagnostic-reader-eu-north-1" &&
      output.inventory.phase == "retired" && length(output.inventory.role_names) == 1 &&
      length(output.inventory.ledger_volume_ids) == 0 &&
      length(output.inventory.instance_profile_names) == 0
    )
    error_message = "Retirement keeps only evidence logs, their reader and locked recovery data."
  }
}

run "rejects_foreign_rp" {
  command = plan

  variables {
    rp_hostname = "wallet.example.com"
  }

  expect_failures = [var.rp_hostname]
}

run "rejects_www_rp" {
  command = plan

  variables {
    rp_hostname = "www.demousd.example"
  }

  expect_failures = [var.rp_hostname]
}

# The earlier run-derived naming is superseded by the user-approved apex.
run "rejects_run_subdomain_rp" {
  command = plan

  variables {
    rp_hostname = "demousd-staging-0123456789abcdef.demousd.example"
  }

  expect_failures = [var.rp_hostname]
}

run "rejects_stale_run_id" {
  command = plan

  # Keep the dependent secret prefix consistent so only the run ID can fail.
  variables {
    run_id = "demousd-rehearsal-0123456789abcdef"
    secret_arns = {
      for role in ["bootstrap", "migrator", "service", "admin", "issuer", "sponsor"] :
      role => format("%s/%s/%s-ABC123",
        "arn:aws:secretsmanager:eu-north-1:111111111111:secret:demousd",
      "staging/demousd-rehearsal-0123456789abcdef", role)
    }
  }

  expect_failures = [var.run_id]
}

run "rejects_other_secret_prefix" {
  command = plan

  variables {
    # The release root's prefix: a run must never read production or another run's secrets.
    secret_arns = {
      for role in ["bootstrap", "migrator", "service", "admin", "issuer", "sponsor"] :
      role => format("%s/%s-ABC123",
      "arn:aws:secretsmanager:eu-north-1:111111111111:secret:demousd/production", role)
    }
  }

  expect_failures = [var.secret_arns]
}

run "rejects_shared_restore_subnet" {
  command = plan

  variables {
    restore_subnet_id = "subnet-00000000000000001"
  }

  expect_failures = [var.restore_subnet_id]
}

run "rejects_same_az_restore" {
  command = plan

  override_data {
    target = data.aws_subnet.restore
    values = {
      vpc_id                          = "vpc-00000000000000001"
      owner_id                        = "111111111111"
      availability_zone               = "eu-north-1a"
      assign_ipv6_address_on_creation = false
      ipv6_native                     = false
    }
  }

  expect_failures = [data.aws_subnet.restore]
}

run "rejects_foreign_support_role" {
  command = plan

  variables {
    support_role_arn = "arn:aws:iam::999999999999:role/support"
  }

  expect_failures = [var.support_role_arn]
}

run "rejects_unknown_phase" {
  command = plan

  variables {
    phase = "paused"
  }

  expect_failures = [var.phase]
}

# Without a snapshot the clone is a blank disk: no lookup, and the ledger binding holds vacuously.
run "blank_restore_disk" {
  command = plan

  variables {
    enable_restore_host = true
  }

  assert {
    condition = (
      length(data.aws_ebs_snapshot.restore) == 0 && length(aws_ebs_volume.restore) == 1 &&
      aws_ebs_volume.restore[0].availability_zone == "eu-north-1b" &&
      aws_ebs_volume.restore[0].encrypted && output.restore_target.snapshot_id == null &&
      output.restore_target.az == "eu-north-1b"
    )
    error_message = "Without a snapshot ID the restore host gets a blank encrypted AZ B disk."
  }
}

# Each rejection changes exactly one snapshot attribute from the valid override above. The snapshot
# postcondition rejects owner, state, encryption and RunId at plan time. The clone precondition
# rejects another source volume or key, which needs the ledger. Both checks are evaluated in this
# plan only because the snapshot postcondition references no managed resource (see restore.tf).
run "rejects_foreign_snapshot_owner" {
  command = plan

  variables {
    enable_restore_host = true
    restore_snapshot_id = "snap-0000000000000000e"
  }

  override_data {
    target = data.aws_ebs_snapshot.restore
    values = {
      snapshot_id = "snap-0000000000000000e"
      owner_id    = "999999999999"
      state       = "completed"
      encrypted   = true
      tags        = { RunId = "demousd-staging-0123456789abcdef" }
      volume_id   = "vol-0000000000000000c"
      kms_key_id  = "arn:aws:kms:eu-north-1:111111111111:key/00000000-0000-4000-8000-0000000000e5"
    }
  }

  expect_failures = [data.aws_ebs_snapshot.restore]
}

run "rejects_pending_snapshot" {
  command = plan

  variables {
    enable_restore_host = true
    restore_snapshot_id = "snap-0000000000000000e"
  }

  override_data {
    target = data.aws_ebs_snapshot.restore
    values = {
      snapshot_id = "snap-0000000000000000e"
      owner_id    = "111111111111"
      state       = "pending"
      encrypted   = true
      tags        = { RunId = "demousd-staging-0123456789abcdef" }
      volume_id   = "vol-0000000000000000c"
      kms_key_id  = "arn:aws:kms:eu-north-1:111111111111:key/00000000-0000-4000-8000-0000000000e5"
    }
  }

  expect_failures = [data.aws_ebs_snapshot.restore]
}

run "rejects_unencrypted_snapshot" {
  command = plan

  variables {
    enable_restore_host = true
    restore_snapshot_id = "snap-0000000000000000e"
  }

  override_data {
    target = data.aws_ebs_snapshot.restore
    values = {
      snapshot_id = "snap-0000000000000000e"
      owner_id    = "111111111111"
      state       = "completed"
      encrypted   = false
      tags        = { RunId = "demousd-staging-0123456789abcdef" }
      volume_id   = "vol-0000000000000000c"
      kms_key_id  = "arn:aws:kms:eu-north-1:111111111111:key/00000000-0000-4000-8000-0000000000e5"
    }
  }

  expect_failures = [data.aws_ebs_snapshot.restore]
}

run "rejects_other_run_snapshot" {
  command = plan

  variables {
    enable_restore_host = true
    restore_snapshot_id = "snap-0000000000000000e"
  }

  override_data {
    target = data.aws_ebs_snapshot.restore
    values = {
      snapshot_id = "snap-0000000000000000e"
      owner_id    = "111111111111"
      state       = "completed"
      encrypted   = true
      tags        = { RunId = "demousd-staging-ffffffffffffffff" }
      volume_id   = "vol-0000000000000000c"
      kms_key_id  = "arn:aws:kms:eu-north-1:111111111111:key/00000000-0000-4000-8000-0000000000e5"
    }
  }

  expect_failures = [data.aws_ebs_snapshot.restore]
}

run "rejects_other_volume_snapshot" {
  command = plan

  variables {
    enable_restore_host = true
    restore_snapshot_id = "snap-0000000000000000e"
  }

  override_data {
    target = data.aws_ebs_snapshot.restore
    values = {
      snapshot_id = "snap-0000000000000000e"
      owner_id    = "111111111111"
      state       = "completed"
      encrypted   = true
      tags        = { RunId = "demousd-staging-0123456789abcdef" }
      volume_id   = "vol-0000000000000000f"
      kms_key_id  = "arn:aws:kms:eu-north-1:111111111111:key/00000000-0000-4000-8000-0000000000e5"
    }
  }

  expect_failures = [aws_ebs_volume.restore]
}

run "rejects_other_key_snapshot" {
  command = plan

  variables {
    enable_restore_host = true
    restore_snapshot_id = "snap-0000000000000000e"
  }

  override_data {
    target = data.aws_ebs_snapshot.restore
    values = {
      snapshot_id = "snap-0000000000000000e"
      owner_id    = "111111111111"
      state       = "completed"
      encrypted   = true
      tags        = { RunId = "demousd-staging-0123456789abcdef" }
      volume_id   = "vol-0000000000000000c"
      kms_key_id  = "arn:aws:kms:eu-north-1:111111111111:key/00000000-0000-4000-8000-0000000000ff"
    }
  }

  expect_failures = [aws_ebs_volume.restore]
}

run "rejects_unrendered_log_retention" {
  command = plan

  variables {
    log_retention_days = 45
  }

  expect_failures = [var.log_retention_days]
}

run "rejects_shared_approval_refs" {
  command = plan

  variables {
    approval_refs = {
      cloudRelease   = "EXAMPLE-shared-ticket"
      custody        = "EXAMPLE-shared-ticket"
      sponsorBacking = "EXAMPLE-sponsor-backing-ticket"
    }
  }

  expect_failures = [var.approval_refs]
}

# Exact-ID adoption of the run-reserved address. Mock providers cannot import, so each import run
# overrides aws_eip.rp with the object AWS would return; the import block, wiring and identity
# postcondition are still evaluated from configuration.
run "adopted_eip_import" {
  command = plan

  variables {
    rp_eip = { allocation_id = "eipalloc-0000000000000000d", public_ip = "192.0.2.1" }
  }

  override_resource {
    target          = aws_eip.rp
    override_during = plan
    values          = { id = "eipalloc-0000000000000000d", public_ip = "192.0.2.1", domain = "vpc" }
  }

  assert {
    condition = (
      aws_eip.rp[0].id == "eipalloc-0000000000000000d" &&
      aws_eip_association.host[0].allocation_id == "eipalloc-0000000000000000d" &&
      !aws_eip_association.host[0].allow_reassociation &&
      output.inventory.allocation_ids == ["eipalloc-0000000000000000d"] &&
      output.inventory.rp_public_ips == ["192.0.2.1"]
    )
    error_message = "The adopted reservation backs the association and the inventory."
  }
}

run "rejects_other_adopted_address" {
  command = plan

  variables {
    rp_eip = { allocation_id = "eipalloc-0000000000000000d", public_ip = "198.51.100.7" }
  }

  override_resource {
    target          = aws_eip.rp
    override_during = plan
    values          = { id = "eipalloc-0000000000000000d", public_ip = "192.0.2.1", domain = "vpc" }
  }

  expect_failures = [aws_eip.rp]
}

run "rejects_malformed_adopted_eip" {
  command = plan

  variables {
    rp_eip = { allocation_id = "eipalloc-NOTHEX", public_ip = "192.0.2.1" }
  }

  expect_failures = [var.rp_eip]
}

run "retired_adoption_imports_nothing" {
  command = plan

  variables {
    phase  = "retired"
    rp_eip = { allocation_id = "eipalloc-0000000000000000d", public_ip = "192.0.2.1" }
  }

  assert {
    condition     = length(aws_eip.rp) == 0 && length(output.inventory.allocation_ids) == 0
    error_message = "A retired plan neither imports nor keeps the run address."
  }
}

run "source_inventory" {
  command = plan

  # Override files would merge into these blocks unread; keep the exact file set.
  assert {
    condition = (
      setunion(fileset(path.module, "*.tf"), fileset(path.module, "*.tf.json")) == toset([
        "compute.tf", "demo-inbox.tf", "iam.tf", "logs.tf", "main.tf", "network.tf", "outputs.tf",
        "recovery-delivery.tf", "recovery.tf", "restore.tf", "variables.tf", "versions.tf",
      ])
    )
    error_message = "Unexpected Terraform file in the hosted-staging root."
  }
}
