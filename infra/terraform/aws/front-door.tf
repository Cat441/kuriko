# The way in. Two CloudFront distributions, one for the web app and one for the gateway and every tool's
# address, both reaching one internal load balancer through a CloudFront VPC origin: the load balancer
# has no public address, and only CloudFront can reach it. Each distribution adds a header of its own
# with a random value, and the load balancer sends a request on only if it carries one of them: so a
# request through the web app's distribution can never reach the gateway, nor the other way round.
#
# CloudFront to the load balancer is plain HTTP, inside AWS's network and this VPC (AWS's own pattern
# for VPC origins). Browsers to CloudFront are HTTPS only.

data "aws_ec2_managed_prefix_list" "cloudfront" {
  name = "com.amazonaws.global.cloudfront.origin-facing"
}

resource "aws_security_group" "load_balancer" {
  name        = "${var.prefix}-load-balancer"
  description = "Kuriko load balancer: CloudFront only"
  vpc_id      = aws_vpc.kuriko.id
  tags        = local.tags
}

resource "aws_vpc_security_group_ingress_rule" "load_balancer_from_cloudfront" {
  security_group_id = aws_security_group.load_balancer.id
  prefix_list_id    = data.aws_ec2_managed_prefix_list.cloudfront.id
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
  description       = "CloudFront VPC origin"
}

resource "aws_vpc_security_group_egress_rule" "load_balancer_to_apps" {
  for_each                     = { web = 3000, gateway = 3939 }
  security_group_id            = aws_security_group.load_balancer.id
  referenced_security_group_id = aws_security_group.apps.id
  ip_protocol                  = "tcp"
  from_port                    = each.value
  to_port                      = each.value
  description                  = "To the ${each.key}"
}

resource "aws_lb" "kuriko" {
  name                       = var.prefix
  internal                   = true
  load_balancer_type         = "application"
  subnets                    = aws_subnet.private[*].id
  security_groups            = [aws_security_group.load_balancer.id]
  idle_timeout               = 300
  drop_invalid_header_fields = true
  tags                       = local.tags
}

resource "aws_lb_target_group" "apps" {
  for_each             = { for k, v in local.apps : k => v if v.port != null }
  name                 = "${var.prefix}-${each.key}"
  port                 = each.value.port
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = aws_vpc.kuriko.id
  deregistration_delay = 30
  health_check {
    path                = each.value.health
    matcher             = "200"
    interval            = 15
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
  tags = local.tags
}

resource "aws_lb_listener" "kuriko" {
  load_balancer_arn = aws_lb.kuriko.arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      message_body = "Not found"
      status_code  = "404"
    }
  }
  tags = local.tags
}

# Each distribution's own header value. Not a credential (the load balancer is reachable only from
# CloudFront anyway): it says which distribution a request came through.
resource "random_password" "origin" {
  for_each = toset(["web", "gateway"])
  length   = 32
  special  = false
}

resource "aws_lb_listener_rule" "apps" {
  for_each     = { web = 10, gateway = 20 }
  listener_arn = aws_lb_listener.kuriko.arn
  priority     = each.value
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.apps[each.key].arn
  }
  condition {
    http_header {
      http_header_name = "x-kuriko-origin"
      values           = [random_password.origin[each.key].result]
    }
  }
  tags = local.tags
}

resource "aws_cloudfront_vpc_origin" "kuriko" {
  vpc_origin_endpoint_config {
    name                   = var.prefix
    arn                    = aws_lb.kuriko.arn
    http_port              = 80
    https_port             = 443
    origin_protocol_policy = "http-only"
    origin_ssl_protocols {
      items    = ["TLSv1.2"]
      quantity = 1
    }
  }
  tags = local.tags
  # VPC origins need the VPC to have an internet gateway (they route nothing through it).
  depends_on = [aws_internet_gateway.kuriko]
}

# ---------------------------------------------------------------- certificate

locals {
  make_certificate = var.certificate_arn == null
  names            = [var.domains.web, var.domains.gateway, "*.${var.domains.tools}"]
  zone_of = {
    (var.domains.web)        = var.dns.zone_id
    (var.domains.gateway)    = var.dns.zone_id
    "*.${var.domains.tools}" = coalesce(var.dns.tools_zone_id, var.dns.zone_id, "-")
  }
  certificate_arn = local.make_certificate ? aws_acm_certificate_validation.kuriko[0].certificate_arn : var.certificate_arn
}

check "dns_or_certificate" {
  assert {
    condition     = var.certificate_arn != null || (var.dns.zone_id != null)
    error_message = "Give dns.zone_id (and dns.tools_zone_id if the tools domain is in another zone), or certificate_arn to manage DNS yourself."
  }
}

# CloudFront's certificates live in us-east-1, whichever region Kuriko runs in.
resource "aws_acm_certificate" "kuriko" {
  count                     = local.make_certificate ? 1 : 0
  provider                  = aws.us_east_1
  domain_name               = var.domains.web
  subject_alternative_names = slice(local.names, 1, 3)
  validation_method         = "DNS"
  tags                      = local.tags
  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "validation" {
  for_each        = local.make_certificate ? { for o in aws_acm_certificate.kuriko[0].domain_validation_options : o.domain_name => o } : {}
  zone_id         = local.zone_of[each.key]
  name            = each.value.resource_record_name
  type            = each.value.resource_record_type
  records         = [each.value.resource_record_value]
  ttl             = 300
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "kuriko" {
  count                   = local.make_certificate ? 1 : 0
  provider                = aws.us_east_1
  certificate_arn         = aws_acm_certificate.kuriko[0].arn
  validation_record_fqdns = [for r in aws_route53_record.validation : r.fqdn]
}

# ---------------------------------------------------------------- distributions

data "aws_cloudfront_cache_policy" "disabled" {
  name = "Managed-CachingDisabled"
}

data "aws_cloudfront_origin_request_policy" "all_viewer" {
  name = "Managed-AllViewer"
}

data "aws_cloudfront_origin_request_policy" "all_viewer_except_host" {
  name = "Managed-AllViewerExceptHostHeader"
}

# The web app needs the browser's Authorization on every request (Better Auth's sign-in for Claude reads
# it on GETs too), and CloudFront passes it on a GET only if it's in the cache key, which needs caching
# on. So: keyed on it, every cookie and the whole query, and kept at most a second, and then only if the
# web app says it may be.
resource "aws_cloudfront_cache_policy" "web" {
  name        = "${var.prefix}-web"
  comment     = "Kuriko's web app: next to no caching, keyed on who's asking"
  min_ttl     = 0
  default_ttl = 0
  max_ttl     = 1
  parameters_in_cache_key_and_forwarded_to_origin {
    headers_config {
      header_behavior = "whitelist"
      headers {
        items = ["Authorization"]
      }
    }
    cookies_config {
      cookie_behavior = "all"
    }
    query_strings_config {
      query_string_behavior = "all"
    }
    enable_accept_encoding_brotli = true
    enable_accept_encoding_gzip   = true
  }
}

# The gateway's front door (packages/adapters/aws/README.md, "Tools' addresses and the front door"):
# the browser's Host and Authorization, in headers of Kuriko's own that the browser can't set.
resource "aws_cloudfront_function" "front_door" {
  name    = "${var.prefix}-front-door"
  runtime = "cloudfront-js-2.0"
  comment = "Kuriko's gateway: Host and Authorization into x-forwarded-host and x-kuriko-authorization"
  publish = true
  code    = file("${path.module}/front-door.js")
}

locals {
  distributions = {
    web = {
      aliases        = [var.domains.web]
      cache_policy   = aws_cloudfront_cache_policy.web.id
      request_policy = data.aws_cloudfront_origin_request_policy.all_viewer.id
      function       = null
    }
    gateway = {
      aliases        = [var.domains.gateway, "*.${var.domains.tools}"]
      cache_policy   = data.aws_cloudfront_cache_policy.disabled.id
      request_policy = data.aws_cloudfront_origin_request_policy.all_viewer_except_host.id
      function       = aws_cloudfront_function.front_door.arn
    }
  }
}

resource "aws_cloudfront_distribution" "kuriko" {
  for_each        = local.distributions
  enabled         = true
  comment         = "Kuriko's ${each.key == "web" ? "web app" : "gateway and tools"} (${var.prefix})"
  aliases         = each.value.aliases
  is_ipv6_enabled = true
  http_version    = "http2and3"
  price_class     = "PriceClass_All"
  tags            = local.tags

  origin {
    origin_id   = "load-balancer"
    domain_name = aws_lb.kuriko.dns_name
    vpc_origin_config {
      vpc_origin_id            = aws_cloudfront_vpc_origin.kuriko.id
      origin_read_timeout      = 60
      origin_keepalive_timeout = 60
    }
    custom_header {
      name  = "x-kuriko-origin"
      value = random_password.origin[each.key].result
    }
  }

  default_cache_behavior {
    target_origin_id         = "load-balancer"
    viewer_protocol_policy   = "redirect-to-https"
    allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods           = ["GET", "HEAD"]
    cache_policy_id          = each.value.cache_policy
    origin_request_policy_id = each.value.request_policy
    compress                 = true
    dynamic "function_association" {
      for_each = each.value.function == null ? [] : [each.value.function]
      content {
        event_type   = "viewer-request"
        function_arn = function_association.value
      }
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }
  viewer_certificate {
    acm_certificate_arn      = local.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

# ---------------------------------------------------------------- names

locals {
  records = {
    web     = { name = var.domains.web, zone = var.dns.zone_id, to = "web" }
    gateway = { name = var.domains.gateway, zone = var.dns.zone_id, to = "gateway" }
    tools   = { name = "*.${var.domains.tools}", zone = coalesce(var.dns.tools_zone_id, var.dns.zone_id, "-"), to = "gateway" }
  }
  record_types = toset(["A", "AAAA"])
}

resource "aws_route53_record" "names" {
  for_each = var.dns.zone_id == null ? {} : { for p in setproduct(keys(local.records), local.record_types) : "${p[0]}-${p[1]}" => merge(local.records[p[0]], { type = p[1] }) }
  zone_id  = each.value.zone
  name     = each.value.name
  type     = each.value.type
  alias {
    name                   = aws_cloudfront_distribution.kuriko[each.value.to].domain_name
    zone_id                = aws_cloudfront_distribution.kuriko[each.value.to].hosted_zone_id
    evaluate_target_health = false
  }
}
