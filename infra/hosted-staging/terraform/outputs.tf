# Public identifiers only. ./deploy.sh reads `inventory` (host instance, ledger volume, address).
output "inventory" {
  value = {
    schema             = "demousd-hosted-staging-state-v3"
    run_id             = var.run_id
    account_id         = var.account_id
    region             = local.region
    phase              = var.phase
    rp_hostname        = var.rp_hostname
    secret_prefix      = local.secret_prefix
    source_revision    = var.source_revision
    approval_refs      = var.approval_refs
    log_retention_days = var.log_retention_days
    instance_ids       = concat(aws_instance.host[*].id, aws_instance.restore[*].id)
    ledger_volume_ids  = aws_ebs_volume.ledger[*].id
    restore_volume_ids = aws_ebs_volume.restore[*].id
    # EBS encryption dependency of the ledger and its snapshots (account default EBS key).
    ledger_kms_key_arns = aws_ebs_volume.ledger[*].kms_key_id
    allocation_ids      = aws_eip.rp[*].id
    # The address the user's external A record must name (dns-handoff) and later leave.
    rp_public_ips      = aws_eip.rp[*].public_ip
    security_group_ids = concat(aws_security_group.host[*].id, aws_security_group.restore[*].id)
    role_names = concat(
      aws_iam_role.host[*].name, aws_iam_role.backup[*].name, aws_iam_role.restore[*].name,
      aws_iam_role.writer[*].name, [aws_iam_role.reader.name],
    )
    instance_profile_names = concat(
      aws_iam_instance_profile.host[*].name, aws_iam_instance_profile.backup[*].name,
      aws_iam_instance_profile.restore[*].name,
    )
    kms_key_arns = [aws_kms_key.logs.arn, aws_kms_key.recovery.arn]
    log_group    = aws_cloudwatch_log_group.diagnostics.name
    bucket       = aws_s3_bucket.recovery.bucket
  }
}

output "origin" {
  value = "https://${var.rp_hostname}"
}

# Install unchanged as /etc/demousd/host.env.
output "host_env" {
  value = local.active ? join("", [
    "AWS_REGION=${local.region}\n",
    "EBS_VOLUME_ID=${aws_ebs_volume.ledger[0].id}\n",
    "SECRET_PREFIX=${local.secret_prefix}\n",
  ]) : null
}

# Install unchanged as /etc/demousd/diagnostics.env.
output "collector_env" {
  value = local.active ? join("", [
    "DIAG_REGION=${local.region}\n",
    "DIAG_ACCOUNT=${var.account_id}\n",
    "DIAG_GROUP_ARN=${local.log_group_arn}\n",
    "DIAG_WRITER_ARN=${aws_iam_role.writer[0].arn}\n",
  ]) : null
}

output "support_reader_arn" {
  value = aws_iam_role.reader.arn
}

# Public half of ops/s3-recovery config.json; key, source system and release digest stay private.
output "recovery_target" {
  value = local.active ? {
    account       = var.account_id
    region        = local.region
    bucket        = aws_s3_bucket.recovery.bucket
    kms           = aws_kms_key.recovery.arn
    source_az     = data.aws_subnet.host[0].availability_zone
    source_volume = aws_ebs_volume.ledger[0].id
  } : null
}

# Restore-host handoff: export EBS_VOLUME_ID and EXPECTED_SNAPSHOT_ID from these values.
output "restore_target" {
  value = local.restore_count == 1 ? {
    instance_id = aws_instance.restore[0].id
    volume_id   = aws_ebs_volume.restore[0].id
    snapshot_id = one(data.aws_ebs_snapshot.restore[*].snapshot_id)
    az          = data.aws_subnet.restore[0].availability_zone
  } : null
}
