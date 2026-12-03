# Exercise the existing Stockholm root, not a copy of its policies. Mock providers only, no AWS
# calls: every run plans except one mocked apply in its own state.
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
    defaults = {
      id  = "i-0000000000000000a"
      arn = "arn:aws:ec2:eu-north-1:111111111111:instance/i-0000000000000000a"
    }
  }

  mock_resource "aws_security_group" {
    defaults = { id = "sg-0000000000000000b" }
  }

  mock_resource "aws_kms_key" {
    defaults = {
      arn = "arn:aws:kms:eu-north-1:111111111111:key/00000000-0000-4000-8000-000000000003"
    }
  }

  mock_resource "aws_s3_bucket" {
    defaults = {
      id  = "demousd-staging-0123456789abcdef-recovery"
      arn = "arn:aws:s3:::demousd-staging-0123456789abcdef-recovery"
    }
  }

  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/unrelated" }
  }
}

# The demo inbox bucket lives in Stockholm beside the recovery bucket, under its own known name.
override_resource {
  target          = aws_s3_bucket.inbox
  override_during = plan
  values = {
    id     = "demousd-staging-0123456789abcdef-demo-inbox"
    bucket = "demousd-staging-0123456789abcdef-demo-inbox"
    arn    = "arn:aws:s3:::demousd-staging-0123456789abcdef-demo-inbox"
  }
}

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

# Use distinct, known IDs for the identities attached to the two deny policies.
override_resource {
  target          = aws_iam_role.host
  override_during = plan
  values = {
    id  = "demousd-staging-0123456789abcdef-host"
    arn = "arn:aws:iam::111111111111:role/demousd-staging/demousd-staging-0123456789abcdef-host"
  }
}

# Separate the diagnostic writer from every other role. The app can assume this role only.
override_resource {
  target          = aws_iam_role.writer
  override_during = plan
  values = {
    id  = "demousd-diagnostic-writer-eu-north-1"
    arn = "arn:aws:iam::111111111111:role/demousd-diagnostic-writer-eu-north-1"
  }
}

override_resource {
  target          = aws_kms_key.authority
  override_during = plan
  values = {
    arn = "arn:aws:kms:eu-north-1:111111111111:key/00000000-0000-4000-8000-000000000004"
  }
}

override_resource {
  target          = aws_db_instance.authority
  override_during = plan
  values = {
    resource_id = "db-ABCDEFGHIJKLMNOPQRSTUVWX12"
    address     = "recovery.example.invalid"
  }
}

# The table ARN is allocated by AWS. Without a plan value the entire jsonencode'd IAM policy,
# including its unrelated SES and RDS statements, can remain unknown until apply.
override_resource {
  target          = aws_dynamodb_table.authority
  override_during = plan
  values = {
    arn = "arn:aws:dynamodb:eu-north-1:111111111111:table/recovery-fence"
  }
}

override_resource {
  target          = aws_iam_role.authority
  override_during = plan
  values          = { arn = "arn:aws:iam::111111111111:role/demousd-staging/authority" }
}

override_resource {
  target          = aws_instance.authority
  override_during = plan
  values = {
    arn        = "arn:aws:ec2:eu-north-1:111111111111:instance/i-0000000000000000f"
    id         = "i-0000000000000000f"
    private_ip = "10.12.16.12"
  }
}

override_resource {
  target          = aws_security_group.authority
  override_during = plan
  values          = { id = "sg-0000000000000000f" }
}

override_resource {
  target          = aws_security_group.authority_db
  override_during = plan
  values          = { id = "sg-0000000000000000e" }
}

# AWS allocates these ARNs. Fixed, well-formed plan values keep the delivery wiring known and
# pass the provider's ARN validation of the topic policy, subscription and SES destination.
override_resource {
  target          = aws_sns_topic.authority_delivery
  override_during = plan
  values = {
    arn = "arn:aws:sns:eu-north-1:111111111111:demousd-staging-0123456789abcdef-recovery-delivery"
  }
}

override_resource {
  target          = aws_sqs_queue.authority_delivery
  override_during = plan
  values = {
    arn = "arn:aws:sqs:eu-north-1:111111111111:demousd-staging-0123456789abcdef-recovery-delivery"
  }
}

variables {
  account_id        = "111111111111"
  run_id            = "demousd-staging-0123456789abcdef"
  phase             = "active"
  vpc_id            = "vpc-00000000000000001"
  subnet_id         = "subnet-00000000000000001"
  restore_subnet_id = "subnet-00000000000000002"
  rp_hostname       = "demousd.example"
  ami_id            = "ami-00000000000000001"
  ami_owner_id      = "222222222222"
  support_role_arn  = "arn:aws:iam::111111111111:role/support"
  source_revision   = "0123456789abcdef0123456789abcdef01234567"
  approval_refs = {
    cloudRelease   = "EXAMPLE-cloud-release-ticket"
    custody        = "EXAMPLE-custody-ticket"
    sponsorBacking = "EXAMPLE-sponsor-backing-ticket"
  }
  log_retention_days = 60
  secret_arns = {
    for role in ["admin", "service", "issuer", "sponsor", "migrator", "bootstrap"] :
    role => join("", [
      "arn:aws:secretsmanager:eu-north-1:111111111111:secret:demousd/staging/",
      "demousd-staging-0123456789abcdef/${role}-ABC123",
    ])
  }
}

run "existing_run_without_wallet_recovery" {
  command = plan

  assert {
    condition = (
      output.wallet_recovery == null && length(aws_instance.authority) == 0 &&
      length(aws_subnet.authority) == 0 && length(aws_nat_gateway.authority) == 0 &&
      length(aws_db_instance.authority) == 0 && length(aws_kms_key.authority) == 0 &&
      length(aws_iam_role_policy.host_guard) == 0 &&
      length(aws_iam_role_policy.authority_session) == 0 &&
      length(aws_iam_role_policy.writer_guard) == 0 &&
      length(aws_dynamodb_table.authority) == 0 &&
      length(aws_sesv2_configuration_set.authority_notice) == 0 &&
      length(aws_sns_topic.authority_delivery) == 0 &&
      length(aws_sqs_queue.authority_delivery) == 0 &&
      length(aws_iam_role_policy.authority_delivery) == 0 &&
      length(aws_s3_bucket.inbox) == 0 && length(aws_ses_active_receipt_rule_set.inbox) == 0 &&
      length(aws_sesv2_email_identity.inbox) == 0
    )
    error_message = "Without release inputs, add no wallet-recovery resources or grants."
  }
}

run "private_wallet_recovery" {
  command = plan

  variables {
    wallet_recovery = {
      sender        = "recovery@example.org"
      key_admin_arn = "arn:aws:iam::111111111111:role/provisioner"
      private_cidrs = ["10.12.16.0/24", "10.12.17.0/24"]
    }
  }

  assert {
    condition = (
      !aws_instance.authority[0].associate_public_ip_address &&
      aws_instance.authority[0].iam_instance_profile ==
      aws_iam_instance_profile.authority[0].name &&
      aws_iam_instance_profile.authority[0].role == aws_iam_role.authority[0].name &&
      aws_iam_role.authority[0].name != aws_iam_role.host[0].name &&
      one(aws_instance.authority[0].metadata_options).http_tokens == "required" &&
      one(aws_instance.authority[0].metadata_options).http_put_response_hop_limit == 1 &&
      one(aws_instance.authority[0].root_block_device).encrypted &&
      alltrue([for subnet in aws_subnet.authority : !subnet.map_public_ip_on_launch]) &&
      toset(aws_subnet.authority[*].availability_zone) == toset(["eu-north-1a", "eu-north-1b"])
    )
    error_message = "Private encrypted host, IMDSv2 and its own EC2 duty are required."
  }

  assert {
    condition = (
      length(aws_security_group.authority[0].ingress) == 1 &&
      alltrue([for rule in aws_security_group.authority[0].ingress : (
        rule.protocol == "tcp" && rule.from_port == 443 && rule.to_port == 443 &&
        rule.security_groups == toset([aws_security_group.host[0].id]) &&
        length(rule.ipv6_cidr_blocks) == 0 && length(rule.cidr_blocks) == 0 && !rule.self
      )]) &&
      aws_vpc_security_group_ingress_rule.authority_db[0].referenced_security_group_id ==
      aws_security_group.authority[0].id &&
      aws_vpc_security_group_ingress_rule.authority_db[0].security_group_id ==
      aws_security_group.authority_db[0].id &&
      aws_vpc_security_group_ingress_rule.authority_db[0].from_port == 5432 &&
      aws_vpc_security_group_ingress_rule.authority_db[0].to_port == 5432 &&
      aws_db_instance.authority[0].vpc_security_group_ids ==
      toset([aws_security_group.authority_db[0].id])
    )
    error_message = "Only the existing proxy can reach private TLS; only authority can reach SQL."
  }

  assert {
    condition = (
      aws_db_instance.authority[0].engine == "postgres" &&
      !aws_db_instance.authority[0].publicly_accessible &&
      aws_db_instance.authority[0].storage_encrypted &&
      aws_db_instance.authority[0].manage_master_user_password &&
      aws_db_instance.authority[0].iam_database_authentication_enabled &&
      aws_db_instance.authority[0].deletion_protection &&
      output.wallet_recovery.env.PGHOST == aws_db_instance.authority[0].address &&
      output.wallet_recovery.env.RP_ID == "demousd.example" &&
      output.wallet_recovery.env.ORIGIN == "https://demousd.example" &&
      output.wallet_recovery.env.RECOVERY_FENCE_TABLE == aws_dynamodb_table.authority[0].name &&
      output.wallet_recovery.env.RECOVERY_KMS_KEY_ARN == aws_kms_key.authority[0].arn &&
      aws_dynamodb_table.authority[0].deletion_protection_enabled &&
      jsondecode(aws_dynamodb_table_item.authority[0].item).db_id.S ==
      aws_db_instance.authority[0].resource_id &&
      jsondecode(aws_dynamodb_table_item.authority[0].item).revision.N == "0"
    )
    error_message = "No public DB or static password. The fence identifies the DB incarnation."
  }

  assert {
    condition = (
      aws_kms_key.authority[0].key_usage == "SIGN_VERIFY" &&
      aws_kms_key.authority[0].customer_master_key_spec == "ECC_SECG_P256K1" &&
      length(jsondecode(aws_kms_key.authority[0].policy).Statement) == 6 &&
      jsondecode(aws_kms_key.authority[0].policy).Statement[0].Principal.AWS ==
      var.wallet_recovery.key_admin_arn &&
      jsondecode(aws_kms_key.authority[0].policy).Statement[1] == {
        Sid       = "NoGrants"
        Effect    = "Deny"
        Principal = "*"
        Resource  = "*"
        Action    = "kms:CreateGrant"
      } &&
      jsondecode(aws_kms_key.authority[0].policy).Statement[2] == {
        Sid       = "OnlyAuthorityRole"
        Effect    = "Deny"
        Principal = "*"
        Resource  = "*"
        Action    = ["kms:GetPublicKey", "kms:Sign"]
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = aws_iam_role.authority[0].arn } }
      } &&
      jsondecode(aws_kms_key.authority[0].policy).Statement[3] == {
        Sid       = "OnlyCurrentInstance"
        Effect    = "Deny"
        Principal = "*"
        Resource  = "*"
        Action    = ["kms:GetPublicKey", "kms:Sign"]
        Condition = { ArnNotEquals = { "ec2:SourceInstanceARN" = aws_instance.authority[0].arn } }
      } &&
      jsondecode(aws_kms_key.authority[0].policy).Statement[4] == {
        Sid       = "PinPublicKey"
        Effect    = "Allow"
        Principal = { AWS = aws_iam_role.authority[0].arn }
        Resource  = "*"
        Action    = "kms:GetPublicKey"
      } &&
      jsondecode(aws_kms_key.authority[0].policy).Statement[5].Action == "kms:Sign" &&
      jsondecode(aws_kms_key.authority[0].policy).Statement[5].Effect == "Allow" &&
      jsondecode(aws_kms_key.authority[0].policy).Statement[5].Principal.AWS ==
      aws_iam_role.authority[0].arn &&
      jsondecode(aws_kms_key.authority[0].policy).Statement[5].Condition.StringEquals == {
        "kms:MessageType" = "DIGEST", "kms:SigningAlgorithm" = "ECDSA_SHA_256"
      }
    )
    error_message = "Even an IAM allow or KMS grant must not authorize another signing principal."
  }

  assert {
    condition = (
      length(jsondecode(aws_iam_role_policy.authority[0].policy).Statement) == 3 &&
      jsondecode(aws_iam_role_policy.authority[0].policy).Statement[0].Action == "rds-db:connect" &&
      jsondecode(aws_iam_role_policy.authority[0].policy).Statement[0].Resource == join("", [
        "arn:aws:rds-db:eu-north-1:111111111111:dbuser:",
        "db-ABCDEFGHIJKLMNOPQRSTUVWX12/recovery_service",
      ]) &&
      jsondecode(aws_iam_role_policy.authority[0].policy).Statement[1].Action == "ses:SendEmail" &&
      jsondecode(aws_iam_role_policy.authority[0].policy).Statement[1].Resource == [
        "arn:aws:ses:eu-north-1:111111111111:identity/recovery@example.org",
        join("", [
          "arn:aws:ses:eu-north-1:111111111111:configuration-set/",
          "demousd-staging-0123456789abcdef-recovery-notice",
        ]),
      ] &&
      jsondecode(aws_iam_role_policy.authority[0].policy).Statement[1].Condition.StringEquals == {
        "ses:FromAddress" = "recovery@example.org"
      } &&
      jsondecode(aws_iam_role_policy.authority[0].policy).Statement[2].Action ==
      ["dynamodb:GetItem", "dynamodb:UpdateItem"] &&
      jsondecode(aws_iam_role_policy.authority[0].policy).Statement[2].Resource ==
      aws_dynamodb_table.authority[0].arn &&
      jsondecode(aws_iam_role_policy.authority[0].policy).Statement[2].Condition == {
        "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["wallet-recovery"] }
        ArnEquals                   = { "ec2:SourceInstanceARN" = aws_instance.authority[0].arn }
      }
    )
    error_message = "Recovery needs only one DB user, one mailbox and one external cursor."
  }

  # SSM Agent fetches credentials and registers once at boot, so aws_instance.authority depends
  # on this grant. It names no instance, DB or fence table, so it exists before launch and even
  # when a partial bootstrap never created the journal DB. Every data grant stays instance-bound.
  assert {
    condition = (
      aws_iam_role_policy.authority_session[0].role == aws_iam_role.authority[0].id &&
      jsondecode(aws_iam_role_policy.authority_session[0].policy).Statement == [{
        Sid       = "ReceiveSourceOverSSM"
        Effect    = "Allow"
        Action    = local.session_actions
        Resource  = "*"
        Condition = { StringEquals = { "aws:RequestedRegion" = "eu-north-1" } }
      }] &&
      alltrue(flatten([
        for p in [
          aws_iam_role_policy.authority, aws_iam_role_policy.authority_delivery,
          aws_iam_role_policy.authority_sender_identity,
        ] :
        [for s in jsondecode(p[0].policy).Statement : (
          try(s.Condition.ArnEquals["ec2:SourceInstanceARN"], "") ==
          aws_instance.authority[0].arn &&
          length([for a in flatten([s.Action]) : a if can(regex("^ssm", a))]) == 0
        )]
      ]))
    )
    error_message = "Grant only SSM before launch; keep every data grant on the current instance."
  }

  assert {
    condition = (
      aws_iam_role_policy.host_guard[0].role == aws_iam_role.host[0].id &&
      jsondecode(aws_iam_role_policy.host_guard[0].policy).Statement[0].Effect == "Deny" &&
      toset(jsondecode(aws_iam_role_policy.host_guard[0].policy).Statement[0].NotAction) ==
      setunion(toset(local.session_actions), toset([
        "ec2:DescribeVolumes", "secretsmanager:GetSecretValue",
        "sts:AssumeRole", "lambda:InvokeFunction",
      ])) &&
      jsondecode(aws_iam_role_policy.host_guard[0].policy).Statement[1] == {
        Effect = "Deny", Action = "sts:AssumeRole", NotResource = aws_iam_role.writer[0].arn
      }
    )
    error_message = "The app host may assume only the constrained diagnostic writer."
  }

  assert {
    condition = (
      aws_iam_role_policy.writer_guard[0].role == aws_iam_role.writer[0].id &&
      jsondecode(aws_iam_role_policy.writer_guard[0].policy).Statement == [{
        Effect    = "Deny"
        Resource  = "*"
        NotAction = ["logs:PutLogEvents", "kms:GenerateDataKey", "kms:Encrypt"]
      }]
    )
    error_message = "The diagnostic writer must not escalate beyond log writing and encryption."
  }
}

# Stockholm SES is in the sandbox: SendEmail is authorized against the recipient's identity as well,
# so the restricted lane names exactly its sender and one verified recipient, and no other.
run "sandbox_recipient_lane" {
  command = plan

  variables {
    wallet_recovery = {
      sender         = "recovery@example.org"
      test_recipient = "holder@example.org"
      key_admin_arn  = "arn:aws:iam::111111111111:role/provisioner"
      private_cidrs  = ["10.12.16.0/24", "10.12.17.0/24"]
    }
  }

  assert {
    condition = (
      jsondecode(aws_iam_role_policy.authority[0].policy).Statement[1].Resource == [
        "arn:aws:ses:eu-north-1:111111111111:identity/recovery@example.org",
        "arn:aws:ses:eu-north-1:111111111111:identity/holder@example.org",
        join("", [
          "arn:aws:ses:eu-north-1:111111111111:configuration-set/",
          "demousd-staging-0123456789abcdef-recovery-notice",
        ]),
      ] &&
      length(aws_s3_bucket.inbox) == 0 && output.wallet_recovery.demo_inbox == null &&
      jsondecode(aws_iam_role_policy.authority[0].policy).Statement[1].Condition == {
        StringEquals                = { "ses:FromAddress" = "recovery@example.org" }
        ArnEquals                   = { "ec2:SourceInstanceARN" = aws_instance.authority[0].arn }
        "ForAllValues:StringEquals" = { "ses:Recipients" = "holder@example.org" }
        Null                        = { "ses:Recipients" = "false" }
      } &&
      output.wallet_recovery.test_recipient == "holder@example.org"
    )
    error_message = "The sandbox lane must authorize its one recipient identity and nothing else."
  }
}

# The runtime's notice set and delivery queue (production.ts) come from Terraform, in exactly the
# forms mail.ts accepts. Only SES for that set can publish evidence and only the topic can write
# the queue: neither the app host nor the authority can inject an event or read another's.
# A plan, like every other run: a mocked apply regenerates the random computed values that the
# plan-time overrides leave unspecified, which Terraform rejects as an inconsistent final plan.
run "authenticated_delivery_evidence" {
  command = plan

  variables {
    wallet_recovery = {
      sender        = "recovery@example.org"
      key_admin_arn = "arn:aws:iam::111111111111:role/provisioner"
      private_cidrs = ["10.12.16.0/24", "10.12.17.0/24"]
    }
  }

  assert {
    condition = (
      output.wallet_recovery.env.RECOVERY_SES_CONFIGURATION_SET ==
      "demousd-staging-0123456789abcdef-recovery-notice" &&
      can(regex(
        "^[A-Za-z0-9_-]{1,64}$", output.wallet_recovery.env.RECOVERY_SES_CONFIGURATION_SET,
      )) &&
      output.wallet_recovery.env.RECOVERY_DELIVERY_QUEUE_URL == join("/", [
        "https://sqs.eu-north-1.amazonaws.com/111111111111",
        "demousd-staging-0123456789abcdef-recovery-delivery",
      ]) &&
      can(regex(
        "^https://sqs\\.eu-north-1\\.amazonaws\\.com/\\d{12}/[A-Za-z0-9_-]{1,80}$",
        output.wallet_recovery.env.RECOVERY_DELIVERY_QUEUE_URL,
      )) &&
      aws_sqs_queue.authority_delivery[0].name ==
      "demousd-staging-0123456789abcdef-recovery-delivery" &&
      aws_sqs_queue.authority_delivery[0].sqs_managed_sse_enabled &&
      aws_sqs_queue.authority_delivery[0].message_retention_seconds == 1209600 &&
      output.wallet_recovery.delivery_topic_arn == aws_sns_topic.authority_delivery[0].arn
    )
    error_message = "The runtime needs the exact notice set name and a queue URL mail.ts accepts."
  }

  assert {
    condition = (
      one(aws_sesv2_configuration_set.authority_notice[0].delivery_options).tls_policy ==
      "REQUIRE" &&
      one(one(
        aws_sesv2_configuration_set.authority_notice[0].vdm_options
      ).dashboard_options).engagement_metrics == "DISABLED" &&
      aws_sesv2_configuration_set_event_destination.authority_delivery[0].configuration_set_name ==
      aws_sesv2_configuration_set.authority_notice[0].configuration_set_name &&
      one(
        aws_sesv2_configuration_set_event_destination.authority_delivery[0].event_destination
      ).enabled &&
      toset(one(
        aws_sesv2_configuration_set_event_destination.authority_delivery[0].event_destination
      ).matching_event_types) == toset(["DELIVERY"]) &&
      one(one(
        aws_sesv2_configuration_set_event_destination.authority_delivery[0].event_destination
      ).sns_destination).topic_arn == aws_sns_topic.authority_delivery[0].arn &&
      aws_sns_topic_subscription.authority_delivery[0].protocol == "sqs" &&
      aws_sns_topic_subscription.authority_delivery[0].raw_message_delivery &&
      aws_sns_topic_subscription.authority_delivery[0].endpoint ==
      aws_sqs_queue.authority_delivery[0].arn
    )
    error_message = "Publish untracked Delivery events only, as raw SES JSON, to the one queue."
  }

  assert {
    condition = (
      local.notice_set_arn == join("", [
        "arn:aws:ses:eu-north-1:111111111111:configuration-set/",
        "demousd-staging-0123456789abcdef-recovery-notice",
      ]) &&
      local.delivery_topic_arn ==
      "arn:aws:sns:eu-north-1:111111111111:demousd-staging-0123456789abcdef-recovery-delivery" &&
      local.delivery_queue_arn ==
      "arn:aws:sqs:eu-north-1:111111111111:demousd-staging-0123456789abcdef-recovery-delivery" &&
      local.service_linked_roles == "arn:aws:iam::111111111111:role/aws-service-role/*" &&
      jsondecode(aws_sns_topic_policy.authority_delivery[0].policy).Statement == [
        {
          Sid       = "SesPublishes"
          Effect    = "Allow"
          Principal = { Service = "ses.amazonaws.com" }
          Action    = "sns:Publish"
          Resource  = local.delivery_topic_arn
          Condition = { StringEquals = { "aws:SourceAccount" = "111111111111" } }
        },
        {
          Sid       = "NoPrincipalPublishes"
          Effect    = "Deny"
          Principal = "*"
          Action    = "sns:Publish"
          Resource  = local.delivery_topic_arn
          Condition = {
            ArnLike    = { "aws:PrincipalArn" = "arn:aws:iam::111111111111:*" }
            ArnNotLike = { "aws:PrincipalArn" = local.service_linked_roles }
          }
        },
      ]
    )
    error_message = "Only SES may publish delivery evidence; no account principal can."
  }

  assert {
    condition = (
      jsondecode(aws_sqs_queue_policy.authority_delivery[0].policy).Statement[0].Principal ==
      { Service = "sns.amazonaws.com" } &&
      jsondecode(aws_sqs_queue_policy.authority_delivery[0].policy).Statement[0].Condition ==
      { ArnEquals = { "aws:SourceArn" = local.delivery_topic_arn } } &&
      jsondecode(aws_sqs_queue_policy.authority_delivery[0].policy).Statement[1] == {
        Sid       = "NoInjectedEvents"
        Effect    = "Deny"
        Principal = "*"
        Action    = "sqs:SendMessage"
        Resource  = local.delivery_queue_arn
        Condition = { ArnNotEquals = { "aws:SourceArn" = local.delivery_topic_arn } }
      } &&
      length(jsondecode(aws_sqs_queue_policy.authority_delivery[0].policy).Statement) == 3 &&
      jsondecode(aws_sqs_queue_policy.authority_delivery[0].policy).Statement[2] == {
        Sid       = "OnlyAuthorityRole"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility"]
        Resource  = local.delivery_queue_arn
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = aws_iam_role.authority[0].arn } }
      } &&
      # The queue grants nothing but the topic's delivery: reads come only from identity policy.
      [
        for s in jsondecode(aws_sqs_queue_policy.authority_delivery[0].policy).Statement :
        [s.Principal, s.Action] if s.Effect == "Allow"
      ] == [[{ Service = "sns.amazonaws.com" }, "sqs:SendMessage"]]
    )
    error_message = "Only the notice topic may write the queue; only this authority may drain it."
  }

  # SQS rejects a queue policy naming ec2:SourceInstanceARN (InvalidParameterValue), as the live
  # Stockholm apply did. Resource policies on the delivery path may use only global aws: keys;
  # the instance binding stays in the authority's identity policy, where IAM evaluates it.
  assert {
    condition = (
      alltrue([
        for policy in [
          aws_sqs_queue_policy.authority_delivery[0].policy,
          aws_sns_topic_policy.authority_delivery[0].policy,
        ] :
        alltrue(flatten([
          for s in jsondecode(policy).Statement : [
            for operator, pairs in try(s.Condition, {}) : [
              for key in keys(pairs) : startswith(key, "aws:")
            ]
          ]
        ]))
      ]) &&
      # The instance-bound drain grant (asserted exactly below) attaches to the authority only.
      aws_iam_role_policy.authority_delivery[0].role == aws_iam_role.authority[0].id
    )
    error_message = "Queue and topic policies take only global keys; the role pins the instance."
  }

  # Evaluate the queue's read deny (ArnNotEquals aws:PrincipalArn) for every role of the run: it
  # spares exactly the authority and denies the app host, its assumable writer, the diagnostic
  # reader and the key administrator, whatever their identity policies allow.
  assert {
    condition = alltrue([
      for probe in [
        { principal = aws_iam_role.authority[0].arn, denied = false },
        { principal = aws_iam_role.host[0].arn, denied = true },
        { principal = aws_iam_role.writer[0].arn, denied = true },
        { principal = aws_iam_role.reader.arn, denied = true },
        { principal = var.wallet_recovery.key_admin_arn, denied = true },
      ] :
      (probe.principal != jsondecode(
        aws_sqs_queue_policy.authority_delivery[0].policy
      ).Statement[2].Condition.ArnNotEquals["aws:PrincipalArn"]) == probe.denied
    ])
    error_message = "Only the authority role may read delivery evidence; the app host may not."
  }

  assert {
    condition = (
      jsondecode(aws_iam_role_policy.authority_delivery[0].policy).Statement == [
        {
          Sid       = "InspectNoticeSet"
          Effect    = "Allow"
          Action    = "ses:GetConfigurationSetEventDestinations"
          Resource  = local.notice_set_arn
          Condition = { ArnEquals = { "ec2:SourceInstanceARN" = aws_instance.authority[0].arn } }
        },
        {
          Sid       = "DrainDeliveryEvidence"
          Effect    = "Allow"
          Action    = ["sqs:ReceiveMessage", "sqs:DeleteMessage"]
          Resource  = local.delivery_queue_arn
          Condition = { ArnEquals = { "ec2:SourceInstanceARN" = aws_instance.authority[0].arn } }
        },
      ] &&
      # Negative control: no grant anywhere lets a host write evidence, and the app host and
      # its only assumable role keep an explicit deny for every SNS, SQS and SES action.
      length(setintersection(toset(flatten([
        for p in [
          aws_iam_role_policy.authority, aws_iam_role_policy.authority_delivery,
          aws_iam_role_policy.authority_sender_identity, aws_iam_role_policy.authority_session,
        ] :
        [for s in jsondecode(p[0].policy).Statement : s.Action if s.Effect == "Allow"]
      ])), toset(["sqs:SendMessage", "sns:Publish", "sqs:*", "sns:*", "*"]))) == 0 &&
      alltrue([for p in [aws_iam_role_policy.host_guard, aws_iam_role_policy.writer_guard] : (
        jsondecode(p[0].policy).Statement[0].Effect == "Deny" &&
        jsondecode(p[0].policy).Statement[0].Resource == "*" &&
        length([for a in jsondecode(p[0].policy).Statement[0].NotAction : a
        if can(regex("^(sqs|sns|ses):|^\\*$", a))]) == 0
      )])
    )
    error_message = "Recovery may only inspect its set and drain its queue; no host may inject."
  }
}

# Demo operator mailbox: Stockholm receipt for exactly the sandbox recipient on a subdomain, stored
# where only the key administrator can read it and only the one receipt rule can write. One
# Stockholm domain identity and one set of DKIM tokens; no other Region appears anywhere.
run "demo_inbox" {
  command = plan

  variables {
    wallet_recovery = {
      sender         = "recovery@example.org"
      test_recipient = "holder@demo-inbox.demousd.example"
      demo_inbox     = true
      key_admin_arn  = "arn:aws:iam::111111111111:role/provisioner"
      private_cidrs  = ["10.12.16.0/24", "10.12.17.0/24"]
    }
  }

  assert {
    condition = (
      aws_sesv2_email_identity.inbox[0].email_identity == "demo-inbox.demousd.example" &&
      aws_ses_receipt_rule.inbox[0].recipients == toset(["holder@demo-inbox.demousd.example"]) &&
      aws_ses_receipt_rule.inbox[0].enabled && aws_ses_receipt_rule.inbox[0].scan_enabled &&
      one(aws_ses_receipt_rule.inbox[0].s3_action).bucket_name == aws_s3_bucket.inbox[0].id &&
      one(aws_ses_receipt_rule.inbox[0].s3_action).object_key_prefix == "inbox/" &&
      aws_ses_active_receipt_rule_set.inbox[0].rule_set_name ==
      "demousd-staging-0123456789abcdef-demo-inbox" &&
      output.wallet_recovery.demo_inbox.region == "eu-north-1" &&
      output.wallet_recovery.demo_inbox.mx == "10 inbound-smtp.eu-north-1.amazonaws.com" &&
      !contains(keys(output.wallet_recovery.demo_inbox), "sending_dkim_tokens") &&
      length(aws_sesv2_email_identity.inbox) == 1 &&
      output.wallet_recovery.demo_inbox.domain == "demo-inbox.demousd.example" &&
      output.wallet_recovery.demo_inbox.mailbox == "holder@demo-inbox.demousd.example" &&
      output.wallet_recovery.demo_inbox.bucket == "demousd-staging-0123456789abcdef-demo-inbox" &&
      jsondecode(aws_iam_role_policy.authority[0].policy).Statement[1].Resource[1] ==
      "arn:aws:ses:eu-north-1:111111111111:identity/holder@demo-inbox.demousd.example"
    )
    error_message = "Receive exactly the sandbox recipient on its subdomain, nothing at the apex."
  }

  assert {
    condition = (
      jsondecode(aws_s3_bucket_policy.inbox[0].policy).Statement[0].Condition == {
        StringEquals = { "aws:SourceAccount" = "111111111111" }
        ArnEquals = { "aws:SourceArn" = join("", [
          "arn:aws:ses:eu-north-1:111111111111:receipt-rule-set/",
          "demousd-staging-0123456789abcdef-demo-inbox:receipt-rule/mailbox",
        ]) }
      } &&
      jsondecode(aws_s3_bucket_policy.inbox[0].policy).Statement[1].Effect == "Deny" &&
      jsondecode(aws_s3_bucket_policy.inbox[0].policy).Statement[1].Action == "s3:PutObject" &&
      jsondecode(aws_s3_bucket_policy.inbox[0].policy).Statement[1].Condition == {
        ArnNotEquals = { "aws:SourceArn" = local.inbox_rule_arn }
      } &&
      jsondecode(aws_s3_bucket_policy.inbox[0].policy).Statement[2] == {
        Sid       = "OnlyOperatorReads"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["s3:GetObject", "s3:GetObjectVersion"]
        Resource  = "arn:aws:s3:::demousd-staging-0123456789abcdef-demo-inbox/*"
        Condition = {
          ArnNotEquals = { "aws:PrincipalArn" = "arn:aws:iam::111111111111:role/provisioner" }
        }
      } &&
      aws_s3_bucket_public_access_block.inbox[0].restrict_public_buckets
    )
    error_message = "Only the receipt rule writes the demo mailbox; only the operator reads it."
  }
}

# The real bootstrap: a /24 VPC whose first two /26s are taken and an empty Stockholm SES. The
# authority gets the two free /26s, and the demo mailbox is both sender and sandbox recipient, so
# the subdomain's one Stockholm domain identity signs too and the policy names the mailbox once.
run "demo_bootstrap_in_shared_vpc" {
  command = plan

  variables {
    wallet_recovery = {
      sender         = "holder@demo-inbox.demousd.example"
      test_recipient = "holder@demo-inbox.demousd.example"
      demo_inbox     = true
      key_admin_arn  = "arn:aws:iam::111111111111:role/provisioner"
      private_cidrs  = ["10.94.0.128/26", "10.94.0.192/26"]
    }
  }

  assert {
    condition = (
      tolist(aws_subnet.authority[*].cidr_block) == tolist(["10.94.0.128/26", "10.94.0.192/26"]) &&
      tolist(aws_subnet.authority[*].availability_zone) == tolist(["eu-north-1a", "eu-north-1b"]) &&
      aws_db_subnet_group.authority[0].name == "demousd-staging-0123456789abcdef-wallet-recovery" &&
      tolist(output.wallet_recovery.private_cidrs) == tolist(var.wallet_recovery.private_cidrs)
    )
    error_message = "The authority must use exactly the two free /26s, one per reviewed AZ."
  }

  # The live free-plan account refused 14 days (FreeTierRestrictionError). Keep automated backups
  # on (0 disables them and point-in-time restore) within that plan's 1-day maximum.
  assert {
    condition     = aws_db_instance.authority[0].backup_retention_period == 1
    error_message = "Keep one day of automated journal backups, within the free-plan maximum."
  }

  assert {
    condition = (
      length(aws_sesv2_email_identity.inbox) == 1 &&
      aws_sesv2_email_identity.inbox[0].email_identity == "demo-inbox.demousd.example" &&
      output.wallet_recovery.demo_inbox.mx == "10 inbound-smtp.eu-north-1.amazonaws.com" &&
      aws_ses_receipt_rule.inbox[0].recipients == toset(["holder@demo-inbox.demousd.example"]) &&
      output.wallet_recovery.env.RECOVERY_SES_FROM == "holder@demo-inbox.demousd.example"
    )
    error_message = "Bootstrap only the subdomain's Stockholm identity, never the apex."
  }

  assert {
    condition = (
      jsondecode(aws_iam_role_policy.authority[0].policy).Statement[1].Resource == [
        "arn:aws:ses:eu-north-1:111111111111:identity/holder@demo-inbox.demousd.example",
        join("", [
          "arn:aws:ses:eu-north-1:111111111111:configuration-set/",
          "demousd-staging-0123456789abcdef-recovery-notice",
        ]),
      ] &&
      jsondecode(aws_iam_role_policy.authority[0].policy).Statement[1].Condition == {
        StringEquals                = { "ses:FromAddress" = "holder@demo-inbox.demousd.example" }
        ArnEquals                   = { "ec2:SourceInstanceARN" = aws_instance.authority[0].arn }
        "ForAllValues:StringEquals" = { "ses:Recipients" = "holder@demo-inbox.demousd.example" }
        Null                        = { "ses:Recipients" = "false" }
      }
    )
    error_message = "The bootstrapped demo may send only from and to its one mailbox."
  }
}

# Open recipients (SES production access): no test_recipient, so the demo mailbox is the sender.
# Its identity, receipt rule and private bucket stay, and the policy names no recipient at all.
run "open_demo_inbox" {
  command = plan

  variables {
    wallet_recovery = {
      sender        = "holder@demo-inbox.demousd.example"
      demo_inbox    = true
      key_admin_arn = "arn:aws:iam::111111111111:role/provisioner"
      private_cidrs = ["10.94.0.128/26", "10.94.0.192/26"]
    }
  }

  assert {
    condition = (
      length(aws_sesv2_email_identity.inbox) == 1 &&
      aws_sesv2_email_identity.inbox[0].email_identity == "demo-inbox.demousd.example" &&
      aws_ses_receipt_rule.inbox[0].recipients == toset(["holder@demo-inbox.demousd.example"]) &&
      output.wallet_recovery.demo_inbox.domain == "demo-inbox.demousd.example" &&
      output.wallet_recovery.demo_inbox.mailbox == "holder@demo-inbox.demousd.example" &&
      output.wallet_recovery.env.RECOVERY_SES_FROM == "holder@demo-inbox.demousd.example" &&
      output.wallet_recovery.test_recipient == null
    )
    error_message = "An open demo keeps the sender's own mailbox and restricts no recipient."
  }

  assert {
    condition = (
      jsondecode(aws_iam_role_policy.authority[0].policy).Statement[1].Resource == [
        "arn:aws:ses:eu-north-1:111111111111:identity/holder@demo-inbox.demousd.example",
        join("", [
          "arn:aws:ses:eu-north-1:111111111111:configuration-set/",
          "demousd-staging-0123456789abcdef-recovery-notice",
        ]),
      ] &&
      jsondecode(aws_iam_role_policy.authority[0].policy).Statement[1].Condition == {
        StringEquals = { "ses:FromAddress" = "holder@demo-inbox.demousd.example" }
        ArnEquals    = { "ec2:SourceInstanceARN" = aws_instance.authority[0].arn }
      }
    )
    error_message = "An open demo still sends only from its one mailbox and this instance."
  }
}

# Only equal-size aligned /24s or /26s: anything else could overlap or leave the reviewed layout.
run "reject_misaligned_private_block" {
  command = plan

  variables {
    wallet_recovery = {
      sender        = "recovery@example.org"
      key_admin_arn = "arn:aws:iam::111111111111:role/provisioner"
      private_cidrs = ["10.94.0.128/26", "10.94.0.200/26"]
    }
  }
  expect_failures = [var.wallet_recovery]
}

run "reject_overlapping_mixed_sizes" {
  command = plan

  variables {
    wallet_recovery = {
      sender        = "recovery@example.org"
      key_admin_arn = "arn:aws:iam::111111111111:role/provisioner"
      private_cidrs = ["10.94.0.0/24", "10.94.0.128/26"]
    }
  }
  expect_failures = [var.wallet_recovery]
}

run "reject_other_block_sizes" {
  command = plan

  variables {
    wallet_recovery = {
      sender        = "recovery@example.org"
      key_admin_arn = "arn:aws:iam::111111111111:role/provisioner"
      private_cidrs = ["10.94.0.0/25", "10.94.0.128/25"]
    }
  }
  expect_failures = [var.wallet_recovery]
}

run "reject_duplicate_private_blocks" {
  command = plan

  variables {
    wallet_recovery = {
      sender        = "recovery@example.org"
      key_admin_arn = "arn:aws:iam::111111111111:role/provisioner"
      private_cidrs = ["10.94.0.192/26", "10.94.0.192/26"]
    }
  }
  expect_failures = [var.wallet_recovery]
}

run "reject_demo_inbox_on_the_apex" {
  command = plan

  variables {
    wallet_recovery = {
      sender         = "recovery@example.org"
      test_recipient = "holder@demousd.example"
      demo_inbox     = true
      key_admin_arn  = "arn:aws:iam::111111111111:role/provisioner"
      private_cidrs  = ["10.12.16.0/24", "10.12.17.0/24"]
    }
  }
  expect_failures = [var.wallet_recovery]
}

# Without test_recipient the demo mailbox is the sender, which must be on an RP subdomain too.
run "reject_open_demo_inbox_off_the_subdomain" {
  command = plan

  variables {
    wallet_recovery = {
      sender        = "recovery@example.org"
      demo_inbox    = true
      key_admin_arn = "arn:aws:iam::111111111111:role/provisioner"
      private_cidrs = ["10.12.16.0/24", "10.12.17.0/24"]
    }
  }
  expect_failures = [var.wallet_recovery]
}

run "reject_a_workload_as_key_administrator" {
  command = plan

  variables {
    wallet_recovery = {
      sender        = "recovery@example.org"
      key_admin_arn = "arn:aws:iam::111111111111:role/demousd-staging/workload"
      private_cidrs = ["10.12.16.0/24", "10.12.17.0/24"]
    }
  }
  expect_failures = [var.wallet_recovery]
}
