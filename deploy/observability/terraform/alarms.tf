locals {
  metrics = {
    Heartbeats = "1"
    NewDrops   = "$.newDrops"
  }
}

# A process high-water mark, not a per-period sum. Only observable on delivered app records.
resource "aws_cloudwatch_log_metric_filter" "app_drops" {
  name           = "app-drops"
  log_group_name = aws_cloudwatch_log_group.diagnostics.name
  pattern        = "{ $.dropped >= 0 }"
  metric_transformation {
    namespace = "Demousd/Diagnostics"
    name      = "AppDrops"
    value     = "$.dropped"
  }
}

resource "aws_cloudwatch_metric_alarm" "app_drops" {
  alarm_name          = "demousd-diagnostics-AppDrops"
  depends_on          = [aws_cloudwatch_log_metric_filter.app_drops]
  namespace           = "Demousd/Diagnostics"
  metric_name         = "AppDrops"
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
}

resource "aws_cloudwatch_log_metric_filter" "collector" {
  for_each       = local.metrics
  name           = "collector-${each.key}"
  log_group_name = aws_cloudwatch_log_group.diagnostics.name
  pattern        = "{ ($.event = \"collector_heartbeat\") && ($.newDrops >= 0) }"
  metric_transformation {
    namespace = "Demousd/Diagnostics"
    name      = each.key
    value     = each.value
  }
}

resource "aws_cloudwatch_metric_alarm" "collector" {
  for_each            = local.metrics
  alarm_name          = "demousd-diagnostics-${each.key}"
  namespace           = "Demousd/Diagnostics"
  metric_name         = each.key
  depends_on          = [aws_cloudwatch_log_metric_filter.collector]
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = each.key == "Heartbeats" ? 1 : 0
  comparison_operator = each.key == "Heartbeats" ? "LessThanThreshold" : "GreaterThanThreshold"
  treat_missing_data  = each.key == "Heartbeats" ? "breaching" : "notBreaching"
}
