-- policy.yaml's max_records_per_day: how many records one person may add, and separately change,
-- through an AI app (MCP) in 24 hours. A whole number or unlimited; no row is 1000.
alter table policy_settings
  drop constraint policy_settings_name_check,
  add constraint policy_settings_name_check check (name in ('reviews', 'analytics', 'usage_report', 'max_records_per_day')),
  add constraint policy_settings_max_records_per_day_check check (name <> 'max_records_per_day' or value ~ '^([0-9]+|unlimited)$');
