# AZ B restore host: no ingress rule, no Secrets Manager access, no signer files, no DNS. It is
# not network-isolated: its public IPv4 address carries outbound HTTPS (SSM, S3, image pulls). The
# The isolated restore rehearsal additionally needs `--network none` containers on this host.
resource "aws_security_group" "restore" {
  count       = local.restore_count
  name        = "${var.run_id}-restore"
  description = "Restore host; no ingress, outbound HTTPS only"
  vpc_id      = var.vpc_id
  ingress     = []
  egress      = local.https_ipv4
}

resource "aws_instance" "restore" {
  count                       = local.restore_count
  ami                         = data.aws_ami.reviewed[0].id
  instance_type               = var.instance_type
  subnet_id                   = data.aws_subnet.restore[0].id
  associate_public_ip_address = true
  vpc_security_group_ids      = [aws_security_group.restore[0].id]
  iam_instance_profile        = aws_iam_instance_profile.restore[0].name
  tags                        = { Name = "${var.run_id}-restore" }

  dynamic "credit_specification" {
    for_each = local.credit_specifications

    content {
      cpu_credits = credit_specification.value.cpu_credits
    }
  }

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
    tags                  = { Name = "${var.run_id}-restore-root", RunId = var.run_id }
  }

  depends_on = [data.aws_route_table.restore, aws_iam_role_policy.restore]
}

# Only this run's completed, encrypted, RunId-tagged snapshot may seed a clone. This postcondition
# must reference no managed resource: Terraform defers a data read whose conditions depend on a
# resource with a pending change (such as the plan that creates or updates the ledger) to apply, so
# the saved plan would neither show nor check the snapshot. The ledger binding is on the clone.
data "aws_ebs_snapshot" "restore" {
  count        = local.restore_count == 1 && var.restore_snapshot_id != null ? 1 : 0
  owners       = [var.account_id]
  snapshot_ids = [var.restore_snapshot_id]

  lifecycle {
    postcondition {
      condition = (
        self.snapshot_id == var.restore_snapshot_id && self.owner_id == var.account_id &&
        self.state == "completed" && self.encrypted &&
        lookup(self.tags, "RunId", "") == var.run_id
      )
      error_message = "Restore only a completed encrypted snapshot tagged with this RunId."
    }
  }
}

# A clone of the validated run snapshot, or a new blank disk for the S3 logical restore.
resource "aws_ebs_volume" "restore" {
  count                = local.restore_count
  availability_zone    = data.aws_subnet.restore[0].availability_zone
  type                 = "gp3"
  size                 = var.ledger_gib
  snapshot_id          = one(data.aws_ebs_snapshot.restore[*].snapshot_id)
  encrypted            = true
  multi_attach_enabled = false
  final_snapshot       = false
  tags                 = { Name = "${var.run_id}-restore" }

  lifecycle {
    # The snapshot must be cut from this run's ledger under the ledger's key. Checked in the plan
    # whenever the ledger ID is known, otherwise during apply before this clone is created. A blank
    # disk reads no snapshot, so the list is empty and the condition holds.
    precondition {
      condition = alltrue([
        for snapshot in data.aws_ebs_snapshot.restore :
        snapshot.volume_id == aws_ebs_volume.ledger[0].id &&
        snapshot.kms_key_id == aws_ebs_volume.ledger[0].kms_key_id
      ])
      error_message = "Clone only a snapshot of this run ledger encrypted under the ledger's key."
    }
  }
}

resource "aws_volume_attachment" "restore" {
  count                          = local.restore_count
  device_name                    = "/dev/sdf"
  volume_id                      = aws_ebs_volume.restore[0].id
  instance_id                    = aws_instance.restore[0].id
  force_detach                   = false
  stop_instance_before_detaching = true
}
