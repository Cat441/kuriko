# Kuriko's own network: two public subnets (the NAT gateway), two private ones (the apps, the database,
# the load balancer). Nothing in it has a public address. The apps reach out (people's sign-in, data
# sources, AWS) through the NAT gateway; nothing reaches in but CloudFront, through its VPC origin.

data "aws_availability_zones" "this" {
  state = "available"
}

locals {
  zones   = slice(data.aws_availability_zones.this.names, 0, 2)
  public  = [for i in range(2) : cidrsubnet(var.network, 4, i)]
  private = [for i in range(2) : cidrsubnet(var.network, 4, 8 + i)]
}

resource "aws_vpc" "kuriko" {
  cidr_block           = var.network
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = merge(local.tags, { Name = var.prefix })
}

# Also what lets CloudFront's VPC origin into the network (it routes nothing through it).
resource "aws_internet_gateway" "kuriko" {
  vpc_id = aws_vpc.kuriko.id
  tags   = merge(local.tags, { Name = var.prefix })
}

resource "aws_subnet" "public" {
  count             = 2
  vpc_id            = aws_vpc.kuriko.id
  cidr_block        = local.public[count.index]
  availability_zone = local.zones[count.index]
  tags              = merge(local.tags, { Name = "${var.prefix}-public-${count.index}" })
}

resource "aws_subnet" "private" {
  count             = 2
  vpc_id            = aws_vpc.kuriko.id
  cidr_block        = local.private[count.index]
  availability_zone = local.zones[count.index]
  tags              = merge(local.tags, { Name = "${var.prefix}-private-${count.index}" })
}

resource "aws_eip" "nat" {
  domain = "vpc"
  tags   = merge(local.tags, { Name = "${var.prefix}-nat" })
}

resource "aws_nat_gateway" "kuriko" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public[0].id
  tags          = merge(local.tags, { Name = var.prefix })
  depends_on    = [aws_internet_gateway.kuriko]
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.kuriko.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.kuriko.id
  }
  tags = merge(local.tags, { Name = "${var.prefix}-public" })
}

resource "aws_route_table" "private" {
  vpc_id = aws_vpc.kuriko.id
  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.kuriko.id
  }
  tags = merge(local.tags, { Name = "${var.prefix}-private" })
}

resource "aws_route_table_association" "public" {
  count          = 2
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table_association" "private" {
  count          = 2
  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = aws_route_table.private.id
}

# The apps: reached only by the load balancer, on their own ports.
resource "aws_security_group" "apps" {
  name        = "${var.prefix}-apps"
  description = "Kuriko web app, gateway and migrate task"
  vpc_id      = aws_vpc.kuriko.id
  egress {
    description = "Out through the NAT gateway: sign-in, data sources, AWS"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
  tags = local.tags
}

resource "aws_vpc_security_group_ingress_rule" "apps_from_load_balancer" {
  for_each                     = { web = 3000, gateway = 3939 }
  security_group_id            = aws_security_group.apps.id
  referenced_security_group_id = aws_security_group.load_balancer.id
  ip_protocol                  = "tcp"
  from_port                    = each.value
  to_port                      = each.value
  description                  = "The load balancer, to the ${each.key}"
}

# A fixed name for the database (db.<prefix>.internal), only inside this network: Kuriko's database
# URLs are written before the database exists, and RDS's own name isn't known until then.
resource "aws_route53_zone" "internal" {
  name = "${var.prefix}.internal"
  vpc {
    vpc_id = aws_vpc.kuriko.id
  }
  tags = local.tags
}

resource "aws_route53_record" "database" {
  zone_id = aws_route53_zone.internal.zone_id
  name    = "db.${var.prefix}.internal"
  type    = "CNAME"
  ttl     = 60
  records = [aws_db_instance.kuriko.address]
}
