# Demo operator mailbox (wallet_recovery.demo_inbox). The mailbox is test_recipient in the
# restricted SES sandbox lane, or the sender itself once recipients are open (no test_recipient,
# SES production access): the sender keeps its identity and the hosted journey keeps a mailbox it
# can read. Stockholm
# SES, the run's only Region, receives mail for exactly that mailbox on its own subdomain of
# rp_hostname (MX inbound-smtp.eu-north-1.amazonaws.com) and stores it in a private bucket that
# only key_admin_arn may read. The apex MX is never involved. No other Region is called: the
# organization denies SES receipt APIs elsewhere. External DNS needs the subdomain MX and the one
# identity's three DKIM CNAMEs; ./deploy.sh inbox prints, checks and reads them. SES allows one
# active receipt rule set per Region: ./deploy.sh infra refuses to activate this one over another.
#
# The subdomain's single Stockholm domain identity both verifies receipt and, when the sender is
# the demo mailbox itself (open recipients, or bootstrap from an empty SES sandbox), signs the
# notices with Easy DKIM.
# ./deploy.sh inbox has Stockholm verify the mailbox by reading the link from this inbox; the
# authority still starts only once check-ses finds the mailbox verified and DKIM signing successful.
locals {
  inbox_count = try(var.wallet_recovery.demo_inbox, false) ? 1 : 0
  inbox_mailbox = try(
    coalesce(var.wallet_recovery.test_recipient, var.wallet_recovery.sender), null
  )
  inbox_region = local.region
  inbox_name   = "${var.run_id}-demo-inbox"
  inbox_prefix = "inbox/"
  inbox_rule   = "mailbox"
  # Variable validation rejects a demo mailbox off the RP's subdomains; plan no domain from one.
  inbox_domain = local.inbox_count == 1 ? try(split("@", local.inbox_mailbox)[1], null) : null
  inbox_rule_arn = join("", [
    "arn:aws:ses:${local.inbox_region}:${var.account_id}:",
    "receipt-rule-set/${local.inbox_name}:receipt-rule/${local.inbox_rule}",
  ])

  inbox_output = local.inbox_count == 0 ? null : {
    region      = local.inbox_region
    domain      = local.inbox_domain
    mailbox     = local.inbox_mailbox
    bucket      = aws_s3_bucket.inbox[0].bucket
    prefix      = local.inbox_prefix
    rule_set    = aws_ses_receipt_rule_set.inbox[0].rule_set_name
    mx          = "10 inbound-smtp.${local.inbox_region}.amazonaws.com"
    dkim_tokens = flatten(aws_sesv2_email_identity.inbox[0].dkim_signing_attributes[*].tokens)
  }
}

# SES receives only for a verified domain. Easy DKIM CNAMEs verify it without touching the apex,
# and the same identity signs as the subdomain, never the apex. No configuration set: mail.ts
# refuses a sender identity that has one.
resource "aws_sesv2_email_identity" "inbox" {
  count          = local.inbox_count
  email_identity = local.inbox_domain

  lifecycle {
    precondition {
      condition     = local.inbox_region == "eu-north-1"
      error_message = "The demo mailbox must stay in Stockholm (eu-north-1), the authorized Region."
    }
  }
}

resource "aws_s3_bucket" "inbox" {
  count         = local.inbox_count
  bucket        = local.inbox_name
  force_destroy = false
}

resource "aws_s3_bucket_ownership_controls" "inbox" {
  count  = local.inbox_count
  bucket = aws_s3_bucket.inbox[0].id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "inbox" {
  count                   = local.inbox_count
  bucket                  = aws_s3_bucket.inbox[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "inbox" {
  count  = local.inbox_count
  bucket = aws_s3_bucket.inbox[0].id

  rule {
    bucket_key_enabled       = false
    blocked_encryption_types = ["SSE-C"]

    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# Keep a week of demo mail; inbox retention does not determine the veto deadline.
resource "aws_s3_bucket_lifecycle_configuration" "inbox" {
  count  = local.inbox_count
  bucket = aws_s3_bucket.inbox[0].id

  rule {
    id     = "expire-demo-mail"
    status = "Enabled"

    filter {
      prefix = local.inbox_prefix
    }

    expiration {
      days = 7
    }
  }
}

# Only the one receipt rule writes; only the operator reads. Nobody can plant or read other mail.
resource "aws_s3_bucket_policy" "inbox" {
  count  = local.inbox_count
  bucket = aws_s3_bucket.inbox[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "MailboxRuleWrites"
        Effect    = "Allow"
        Principal = { Service = "ses.amazonaws.com" }
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.inbox[0].arn}/${local.inbox_prefix}*"
        Condition = {
          StringEquals = { "aws:SourceAccount" = var.account_id }
          ArnEquals    = { "aws:SourceArn" = local.inbox_rule_arn }
        }
      },
      {
        Sid       = "NoPlantedMail"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.inbox[0].arn}/*"
        Condition = { ArnNotEquals = { "aws:SourceArn" = local.inbox_rule_arn } }
      },
      {
        Sid       = "OnlyOperatorReads"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["s3:GetObject", "s3:GetObjectVersion"]
        Resource  = "${aws_s3_bucket.inbox[0].arn}/*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = var.wallet_recovery.key_admin_arn } }
      },
    ]
  })

  depends_on = [aws_s3_bucket_public_access_block.inbox]
}

resource "aws_ses_receipt_rule_set" "inbox" {
  count         = local.inbox_count
  rule_set_name = local.inbox_name
}

resource "aws_ses_receipt_rule" "inbox" {
  count         = local.inbox_count
  name          = local.inbox_rule
  rule_set_name = aws_ses_receipt_rule_set.inbox[0].rule_set_name
  recipients    = [local.inbox_mailbox]
  enabled       = true
  scan_enabled  = true
  tls_policy    = "Require"

  s3_action {
    bucket_name       = aws_s3_bucket.inbox[0].id
    object_key_prefix = local.inbox_prefix
    position          = 1
  }

  depends_on = [aws_s3_bucket_policy.inbox]
}

resource "aws_ses_active_receipt_rule_set" "inbox" {
  count         = local.inbox_count
  rule_set_name = aws_ses_receipt_rule.inbox[0].rule_set_name
}
