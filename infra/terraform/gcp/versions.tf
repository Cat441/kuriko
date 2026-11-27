terraform {
  required_version = ">= 1.11" # write-only attributes (google_sql_user.password_wo)
  required_providers {
    google = { source = "hashicorp/google", version = "8.8.1" }
    random = { source = "hashicorp/random", version = "3.8.1" }
  }
}
