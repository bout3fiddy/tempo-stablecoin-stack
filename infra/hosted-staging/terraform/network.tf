# External lookups exist only while the host does, so a retired or final-destroy plan never fails
# on a later change to the operator's subnets or routes. DNS for the RP is the user's external
# zone: this root reads, creates and deletes no DNS record or zone (see dns.ts handoff).
data "aws_subnet" "host" {
  count = local.host_count
  id    = var.subnet_id

  lifecycle {
    postcondition {
      condition = (
        self.vpc_id == var.vpc_id && self.owner_id == var.account_id &&
        startswith(self.availability_zone, local.region) &&
        !self.assign_ipv6_address_on_creation && !self.ipv6_native
      )
      error_message = "Use an eu-north-1 IPv4 subnet in the staging VPC without automatic IPv6."
    }
  }
}

data "aws_subnet" "restore" {
  count = local.host_count
  id    = var.restore_subnet_id

  lifecycle {
    postcondition {
      condition = (
        self.vpc_id == var.vpc_id && self.owner_id == var.account_id &&
        startswith(self.availability_zone, local.region) &&
        self.availability_zone != data.aws_subnet.host[0].availability_zone &&
        !self.assign_ipv6_address_on_creation && !self.ipv6_native
      )
      error_message = "The restore subnet must be IPv4 in the same VPC but a different AZ."
    }
  }
}

# Require explicit associations rather than guessing which main table applies.
data "aws_route_table" "host" {
  count     = local.host_count
  subnet_id = data.aws_subnet.host[0].id
  vpc_id    = var.vpc_id

  lifecycle {
    postcondition {
      condition = anytrue([for r in self.routes :
        r.cidr_block == "0.0.0.0/0" && try(startswith(r.gateway_id, "igw-"), false)
      ])
      error_message = "The host subnet needs a public IPv4 default route to an Internet gateway."
    }
  }
}

data "aws_route_table" "restore" {
  count     = local.host_count
  subnet_id = data.aws_subnet.restore[0].id
  vpc_id    = var.vpc_id

  lifecycle {
    postcondition {
      condition = anytrue([for r in self.routes :
        r.cidr_block == "0.0.0.0/0" && try(startswith(r.gateway_id, "igw-"), false)
      ])
      error_message = "The restore subnet needs an IPv4 default route for SSM, S3 and images."
    }
  }
}

# An explicit empty set removes existing ingress; omitting inline rules would not manage it.
resource "aws_security_group" "host" {
  count       = local.host_count
  name        = "${var.run_id}-host"
  description = "Run TLS proxy only; SSM sessions use outbound HTTPS"
  vpc_id      = var.vpc_id
  ingress     = var.enable_https_ingress ? local.https_ipv4 : []
  egress      = local.https_ipv4
}

# Exact-ID adoption of the address the host reserved for this run (verify-eip evidence): the
# reviewed saved plan imports exactly that allocation and nothing else. Terraform skips an import
# whose target is already in state, even under another ID, so the postcondition below keeps the
# identity; plan-check refuses any create, replacement or other import in an adopted run.
import {
  for_each = local.active && var.rp_eip != null ? toset([var.rp_eip.allocation_id]) : toset([])
  to       = aws_eip.rp[0]
  id       = each.value
}

# The user's external A record names this address. Retirement releases it only after dns-detach
# verified that no public resolver still answers it for the RP.
resource "aws_eip" "rp" {
  count  = local.host_count
  domain = "vpc"
  tags   = { Name = "${var.run_id}-rp" }

  lifecycle {
    postcondition {
      condition = var.rp_eip == null ? true : (
        self.id == var.rp_eip.allocation_id && self.public_ip == var.rp_eip.public_ip &&
        self.domain == "vpc"
      )
      error_message = "An adopted run keeps exactly its verified allocation and public address."
    }
  }
}

resource "aws_eip_association" "host" {
  count               = local.host_count
  allocation_id       = aws_eip.rp[0].id
  instance_id         = aws_instance.host[0].id
  allow_reassociation = false
}
