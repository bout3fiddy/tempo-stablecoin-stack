mock_provider "aws" {
  mock_resource "aws_kms_key" {
    defaults = {
      arn = "arn:aws:kms:us-east-1:111122223333:key/00000000-0000-4000-a000-000000000000"
    }
  }
}

variables {
  region             = "us-east-1"
  account_id         = "111122223333"
  instance_role_name = "fixture-ec2"
  support_role_name  = "fixture-support"
}

run "bounded_private_destination" {
  command = plan
  assert {
    condition = (
      aws_cloudwatch_log_group.diagnostics.retention_in_days == 14 &&
      aws_cloudwatch_log_group.diagnostics.skip_destroy &&
      aws_iam_role.writer.name != aws_iam_role.reader.name &&
      aws_cloudwatch_log_stream.structured.name == "structured" &&
      aws_cloudwatch_metric_alarm.collector["Heartbeats"].treat_missing_data == "breaching" &&
      aws_cloudwatch_log_metric_filter.app_drops.pattern == "{ $.dropped >= 0 }" &&
      aws_cloudwatch_metric_alarm.app_drops.statistic == "Maximum"
    )
    error_message = "Unexpected retention, stream, identity or alarm configuration."
  }
}

run "retention_ceiling" {
  command = plan
  variables {
    retention_days = 365
  }
  expect_failures = [var.retention_days]
}

run "separate_trust" {
  command = plan
  variables {
    support_role_name = "fixture-ec2"
  }
  expect_failures = [aws_iam_role.reader]
}
