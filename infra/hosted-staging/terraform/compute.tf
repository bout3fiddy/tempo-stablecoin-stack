# SSM Agent version is not an AMI attribute: the operator checks AgentVersion after launch.
data "aws_ami" "reviewed" {
  count              = local.host_count
  owners             = [var.ami_owner_id]
  include_deprecated = true

  filter {
    name   = "image-id"
    values = [var.ami_id]
  }

  lifecycle {
    postcondition {
      condition = (
        self.id == var.ami_id && self.owner_id == var.ami_owner_id &&
        self.state == "available" && self.architecture == "x86_64" && self.ena_support &&
        self.root_device_type == "ebs" && self.virtualization_type == "hvm" &&
        self.platform_details == "Linux/UNIX" && length(self.block_device_mappings) == 1
      )
      error_message = "Use the reviewed available ENA x86_64 HVM Linux AMI with only an EBS root."
    }
  }
}

# No user_data, key pair or launch script: the operator prepares the host over SSM.
resource "aws_instance" "host" {
  count                       = local.host_count
  ami                         = data.aws_ami.reviewed[0].id
  instance_type               = var.instance_type
  subnet_id                   = data.aws_subnet.host[0].id
  associate_public_ip_address = false
  vpc_security_group_ids      = [aws_security_group.host[0].id]
  iam_instance_profile        = aws_iam_instance_profile.host[0].name
  tags                        = { Name = "${var.run_id}-host" }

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
    tags                  = { Name = "${var.run_id}-host-root", RunId = var.run_id }
  }

  lifecycle {
    # AWS provider 6.36 reads an attached EIP as true for this ForceNew launch setting
    # (terraform-provider-aws#37318). Keep false on create; the EIP association owns the IP.
    ignore_changes = [associate_public_ip_address]
  }

  depends_on = [data.aws_route_table.host, aws_iam_role_policy.runtime]
}

# Fresh run ledger. Terraform never formats it. The approved final snapshot is an explicit operator
# cut; final_snapshot is only a backstop if the ledger is ever destroyed. It uses
# the account's default EBS key (aws/ebs unless the account sets a CMK); inventory records it.
resource "aws_ebs_volume" "ledger" {
  count                = local.host_count
  availability_zone    = data.aws_subnet.host[0].availability_zone
  type                 = "gp3"
  size                 = var.ledger_gib
  encrypted            = true
  multi_attach_enabled = false
  final_snapshot       = true
  tags                 = { Name = "${var.run_id}-ledger" }

  # The retire delete first takes the final_snapshot backstop and waits for it to complete, then
  # deletes the volume and waits again. The provider default delete timeout (10m) would interrupt
  # the retire mid-snapshot. Sized for the largest allowed ledger: 256 GiB in 120 minutes needs
  # about 36 MiB/s for a full first copy; the backstop is normally incremental after the approved
  # cut. The 120m applies to the snapshot wait and the delete wait separately, so the worst case
  # approaches 240 minutes: the operator session must outlast the actual worst case with
  # refreshable credentials. An expiry or timeout leaves a partial retire that
  # `capture-partial retire` and `retire-resume` handle from the refreshed resume plan.
  timeouts {
    delete = "120m"
  }
}

resource "aws_volume_attachment" "ledger" {
  count                          = local.host_count
  device_name                    = "/dev/sdf"
  volume_id                      = aws_ebs_volume.ledger[0].id
  instance_id                    = aws_instance.host[0].id
  force_detach                   = false
  stop_instance_before_detaching = true
}
