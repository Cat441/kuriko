# PostgreSQL, inside Kuriko's network only. The owner's password is read from kuriko-database-url as an
# ephemeral value and sent write-only: never in state or the plan, and only when db_password_version
# changes. Kuriko connects with TLS, which RDS requires (rds.force_ssl), without checking
# the certificate (sslmode=no-verify: README, "Kuriko's own secrets").

ephemeral "aws_secretsmanager_secret_version" "database_url" {
  secret_id = data.aws_secretsmanager_secret.kuriko["database_url"].arn
}

resource "aws_db_subnet_group" "kuriko" {
  name       = var.prefix
  subnet_ids = aws_subnet.private[*].id
  tags       = local.tags
}

resource "aws_security_group" "database" {
  name        = "${var.prefix}-database"
  description = "Kuriko database: Kuriko apps only"
  vpc_id      = aws_vpc.kuriko.id
  tags        = local.tags
}

resource "aws_vpc_security_group_ingress_rule" "database_from_apps" {
  security_group_id            = aws_security_group.database.id
  referenced_security_group_id = aws_security_group.apps.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  description                  = "Kuriko apps"
}

resource "aws_db_instance" "kuriko" {
  identifier     = var.prefix
  engine         = "postgres"
  engine_version = "17"
  instance_class = var.db_instance_class
  db_name        = "kuriko"
  username       = "kuriko"
  # The owner's password, from postgres://kuriko:<password>@…, as Kuriko's secrets command writes it.
  password_wo         = regex("^postgres(?:ql)?://[^:]+:([^@]+)@", ephemeral.aws_secretsmanager_secret_version.database_url.secret_string)[0]
  password_wo_version = var.db_password_version

  allocated_storage     = 20
  max_allocated_storage = 100
  storage_type          = "gp3"
  storage_encrypted     = true

  db_subnet_group_name   = aws_db_subnet_group.kuriko.name
  vpc_security_group_ids = [aws_security_group.database.id]
  publicly_accessible    = false

  backup_retention_period    = 7
  auto_minor_version_upgrade = true
  deletion_protection        = var.deletion_protection
  skip_final_snapshot        = !var.deletion_protection
  final_snapshot_identifier  = var.deletion_protection ? "${var.prefix}-final" : null
  tags                       = local.tags
}
