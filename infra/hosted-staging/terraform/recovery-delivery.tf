# Authenticated delivery evidence for recovery notices (server/recovery-runtime/mail.ts). SES
# publishes Delivery events for the notice configuration set to one SNS topic, which forwards the
# raw event to one private queue. Only SES may publish to the topic; only that topic may write the
# queue; only the current authority instance may read or delete from it. No principal in the
# account, including the app host and the authority itself, can inject an event.
#
# Each policy uses only condition keys its service accepts. SQS rejects ec2:SourceInstanceARN in a
# queue policy (InvalidParameterValue), so the queue policy pins the exact authority role with the
# global aws:PrincipalArn key, and the role's identity policy below, the only grant, pins the
# current instance with ec2:SourceInstanceARN. A read needs both.
locals {
  notice_set_name  = "${var.run_id}-recovery-notice"
  delivery_name    = "${var.run_id}-recovery-delivery"
  regional_account = "${local.region}:${var.account_id}"
  notice_set_arn = join("", [
    "arn:aws:ses:${local.regional_account}:configuration-set/", local.notice_set_name,
  ])
  # The created set's name, so the runtime is configured only once the set exists.
  notice_set         = one(aws_sesv2_configuration_set.authority_notice[*].configuration_set_name)
  delivery_topic_arn = "arn:aws:sns:${local.regional_account}:${local.delivery_name}"
  delivery_queue_arn = "arn:aws:sqs:${local.regional_account}:${local.delivery_name}"
  # Queue URLs are determined by Region, account and name; mail.ts accepts only this form.
  delivery_queue_url = join("/", [
    "https://sqs.${local.region}.amazonaws.com", var.account_id, local.delivery_name,
  ])
  delivery_queue_read  = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility"]
  service_linked_roles = "arn:aws:iam::${var.account_id}:role/aws-service-role/*"
}

# No open or click tracking: mail.ts refuses a set whose destinations match OPEN or CLICK, and
# account-level VDM engagement tracking is switched off here so it cannot rewrite the veto link.
resource "aws_sesv2_configuration_set" "authority_notice" {
  count                  = local.authority_count
  configuration_set_name = local.notice_set_name

  delivery_options {
    tls_policy = "REQUIRE"
  }

  vdm_options {
    dashboard_options {
      engagement_metrics = "DISABLED"
    }
  }
}

resource "aws_sns_topic" "authority_delivery" {
  count = local.authority_count
  name  = local.delivery_name
}

# SES publishes as its service principal for this account. No IAM user, role or root session of
# the account may publish, whatever its identity policy says; service-linked roles cannot be
# assumed. mail.ts also pins each event's configuration-set tag, sender and intent.
resource "aws_sns_topic_policy" "authority_delivery" {
  count = local.authority_count
  arn   = aws_sns_topic.authority_delivery[0].arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "SesPublishes"
        Effect    = "Allow"
        Principal = { Service = "ses.amazonaws.com" }
        Action    = "sns:Publish"
        Resource  = local.delivery_topic_arn
        Condition = { StringEquals = { "aws:SourceAccount" = var.account_id } }
      },
      {
        Sid       = "NoPrincipalPublishes"
        Effect    = "Deny"
        Principal = "*"
        Action    = "sns:Publish"
        Resource  = local.delivery_topic_arn
        Condition = {
          ArnLike    = { "aws:PrincipalArn" = "arn:aws:iam::${var.account_id}:*" }
          ArnNotLike = { "aws:PrincipalArn" = local.service_linked_roles }
        }
      },
    ]
  })
}

# Unconsumed evidence is kept for SQS's maximum retention; the authority drains it as it polls.
resource "aws_sqs_queue" "authority_delivery" {
  count                      = local.authority_count
  name                       = local.delivery_name
  message_retention_seconds  = 1209600
  visibility_timeout_seconds = 30
  receive_wait_time_seconds  = 0
  sqs_managed_sse_enabled    = true
}

resource "aws_sqs_queue_policy" "authority_delivery" {
  count     = local.authority_count
  queue_url = aws_sqs_queue.authority_delivery[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "NoticeTopicDelivers"
        Effect    = "Allow"
        Principal = { Service = "sns.amazonaws.com" }
        Action    = "sqs:SendMessage"
        Resource  = local.delivery_queue_arn
        Condition = { ArnEquals = { "aws:SourceArn" = local.delivery_topic_arn } }
      },
      {
        Sid       = "NoInjectedEvents"
        Effect    = "Deny"
        Principal = "*"
        Action    = "sqs:SendMessage"
        Resource  = local.delivery_queue_arn
        Condition = { ArnNotEquals = { "aws:SourceArn" = local.delivery_topic_arn } }
      },
      # Every other principal, including the app host and account administrators, is denied
      # whatever its identity policy allows. The instance binding lives in authority_delivery.
      {
        Sid       = "OnlyAuthorityRole"
        Effect    = "Deny"
        Principal = "*"
        Action    = local.delivery_queue_read
        Resource  = local.delivery_queue_arn
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = aws_iam_role.authority[0].arn } }
      },
    ]
  })
}

# Raw delivery: the queue body is the SES event JSON that deliveryEvent() parses.
resource "aws_sns_topic_subscription" "authority_delivery" {
  count                = local.authority_count
  topic_arn            = aws_sns_topic.authority_delivery[0].arn
  protocol             = "sqs"
  endpoint             = aws_sqs_queue.authority_delivery[0].arn
  raw_message_delivery = true
  depends_on           = [aws_sqs_queue_policy.authority_delivery]
}

# Delivery only. mail.ts requires an enabled DELIVERY destination and ignores everything else.
resource "aws_sesv2_configuration_set_event_destination" "authority_delivery" {
  count                  = local.authority_count
  configuration_set_name = aws_sesv2_configuration_set.authority_notice[0].configuration_set_name
  event_destination_name = "delivery-evidence"

  event_destination {
    enabled              = true
    matching_event_types = ["DELIVERY"]

    sns_destination {
      topic_arn = aws_sns_topic.authority_delivery[0].arn
    }
  }

  depends_on = [
    aws_sns_topic_policy.authority_delivery, aws_sns_topic_subscription.authority_delivery,
  ]
}

# Exactly what journalMail and noticeDeliveries call, from the current authority instance only.
# SendEmail through the notice set is granted with the mailbox in aws_iam_role_policy.authority.
# The queue policy grants no read, so this instance-bound allow is the only path to the evidence.
resource "aws_iam_role_policy" "authority_delivery" {
  count = local.authority_count
  name  = "wallet-recovery-delivery"
  role  = aws_iam_role.authority[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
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
    ]
  })
}
