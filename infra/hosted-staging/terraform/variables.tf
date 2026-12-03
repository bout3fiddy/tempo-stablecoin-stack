variable "account_id" {
  description = "Dedicated staging account with no release, observability or recovery stacks."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "Supply a 12-digit AWS account ID."
  }
}

variable "run_id" {
  description = "Fresh per-run identifier; never reuse one, even after teardown."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^demousd-staging-[0-9a-f]{16}$", var.run_id))
    error_message = "Use demousd-staging- plus 16 fresh random lowercase hex digits."
  }
}

variable "phase" {
  description = "active runs the hosted proof; retired keeps only evidence and recovery retention."
  type        = string
  nullable    = false

  validation {
    condition     = contains(["active", "retired"], var.phase)
    error_message = "Phase must be active or retired."
  }
}

variable "vpc_id" {
  type     = string
  nullable = false

  validation {
    condition     = can(regex("^vpc-([0-9a-f]{8}|[0-9a-f]{17})$", var.vpc_id))
    error_message = "Supply the reviewed VPC ID."
  }
}

variable "subnet_id" {
  description = "Public subnet for the application host (AZ A)."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^subnet-([0-9a-f]{8}|[0-9a-f]{17})$", var.subnet_id))
    error_message = "Supply the reviewed host subnet ID."
  }
}

variable "restore_subnet_id" {
  description = "Public subnet in a different AZ for the isolated restore host (AZ B)."
  type        = string
  nullable    = false

  validation {
    condition = (
      can(regex("^subnet-([0-9a-f]{8}|[0-9a-f]{17})$", var.restore_subnet_id)) &&
      var.restore_subnet_id != var.subnet_id
    )
    error_message = "Supply a reviewed restore subnet distinct from the host subnet."
  }
}

variable "rp_hostname" {
  description = "User-approved RP and origin host: the exact apex of an externally owned zone."
  type        = string
  nullable    = false

  validation {
    condition     = var.rp_hostname == "demousd.example"
    error_message = "The RP must be exactly demousd.example: no www, subdomain or wildcard."
  }
}

variable "ami_id" {
  type     = string
  nullable = false

  validation {
    condition     = can(regex("^ami-[0-9a-f]{17}$", var.ami_id))
    error_message = "Pin an explicit reviewed AMI ID, not a name, SSM alias or latest lookup."
  }
}

variable "ami_owner_id" {
  type     = string
  nullable = false

  validation {
    condition     = can(regex("^[0-9]{12}$", var.ami_owner_id))
    error_message = "Pin the independently reviewed AMI publisher account ID."
  }
}

variable "instance_type" {
  type     = string
  default  = "t3.medium"
  nullable = false

  validation {
    # c7i-flex.large: the free-tier eligible x86_64 4 GiB type where t3.medium is refused.
    condition     = contains(["t3.medium", "t3.large", "c7i-flex.large"], var.instance_type)
    error_message = "Choose t3.medium, t3.large or c7i-flex.large (x86_64 Nitro, at least 4 GiB)."
  }
}

variable "ledger_gib" {
  type     = number
  default  = 32
  nullable = false

  validation {
    condition = (
      floor(var.ledger_gib) == var.ledger_gib && var.ledger_gib >= 16 && var.ledger_gib <= 256
    )
    error_message = "Ledger capacity must be a whole number from 16 to 256 GiB."
  }
}

variable "support_role_arn" {
  description = "Existing SSO/MFA-governed support role trusted by the diagnostic reader."
  type        = string
  nullable    = false

  validation {
    condition = can(regex(
      "^arn:aws:iam::${var.account_id}:role/[A-Za-z0-9+=,.@_/-]{1,512}$", var.support_role_arn
    ))
    error_message = "Supply an existing IAM role ARN in the staging account."
  }
}

variable "secret_arns" {
  description = "Six complete run-scoped secret ARNs (with AWS suffix), never their contents."
  type        = map(string)
  nullable    = false

  validation {
    condition = (
      toset(keys(var.secret_arns)) == local.secret_roles &&
      alltrue([for role, arn in var.secret_arns : can(regex(join("", [
        "^arn:aws:secretsmanager:${local.region}:${var.account_id}:secret:",
        "${local.secret_prefix}/${role}-[A-Za-z0-9]{6}$",
      ]), arn))])
    )
    error_message = "Supply six exact ARNs under demousd/staging/<run_id>/ in this account."
  }
}

variable "enable_https_ingress" {
  description = "Open public IPv4 TCP 443 only after supervised release checks."
  type        = bool
  default     = false
  nullable    = false
}

variable "enable_restore_host" {
  description = "Create the isolated AZ B restore host and its new volume."
  type        = bool
  default     = false
  nullable    = false
}

variable "restore_snapshot_id" {
  description = "Completed RunId-tagged snapshot of this run ledger; null gives a blank S3 disk."
  type        = string
  default     = null

  validation {
    condition = (
      var.restore_snapshot_id == null ||
      can(regex("^snap-[0-9a-f]{17}$", coalesce(var.restore_snapshot_id, "-")))
    )
    error_message = "Supply a full snapshot ID or null."
  }
}

variable "log_retention_days" {
  description = "Rendered from run.schedule: covers startOn through finalNotBefore."
  type        = number
  nullable    = false

  validation {
    condition     = contains([1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180], var.log_retention_days)
    error_message = "Use the retention rendered from the run schedule (1 to 180 days)."
  }
}

variable "source_revision" {
  description = "Reviewed 40-hex source revision of this checkout, recorded in the inventory."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^[0-9a-f]{40}$", var.source_revision))
    error_message = "Supply the full reviewed source revision."
  }
}

variable "rp_eip" {
  description = "Verified run-reserved Elastic IP to import exactly (cli.ts verify-eip), or null."
  type        = object({ allocation_id = string, public_ip = string })
  default     = null

  validation {
    condition = var.rp_eip == null ? true : (
      can(regex("^eipalloc-[0-9a-f]{8,17}$", var.rp_eip.allocation_id)) &&
      can(regex(join("", [
        "^((25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\\.){3}",
        "(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$",
      ]), var.rp_eip.public_ip))
    )
    error_message = "Supply the reserved allocation ID and its public IPv4 address, or null."
  }
}

variable "approval_refs" {
  description = "Cloud release, custody and sponsor backing approval references (identifiers only)."
  type        = map(string)
  nullable    = false

  validation {
    condition = (
      toset(keys(var.approval_refs)) == toset(["cloudRelease", "custody", "sponsorBacking"]) &&
      length(toset(values(var.approval_refs))) == 3 &&
      alltrue([for ref in values(var.approval_refs) :
        can(regex("^[A-Za-z0-9][A-Za-z0-9._:/#-]{7,127}$", ref))
      ])
    )
    error_message = "Supply three distinct approval references."
  }
}
