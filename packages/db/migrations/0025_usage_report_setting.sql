-- policy.yaml's usage_report: on (default) | off. Whether kuriko-web sends Kuriko the daily usage
-- report (docs/telemetry.md). The first report also waits a day from when this migration ran, so an
-- admin can turn it off before anything is sent (packages/db/src/usage-report.ts).
alter table policy_settings
  drop constraint policy_settings_name_check,
  add constraint policy_settings_name_check check (name in ('reviews', 'analytics', 'usage_report')),
  add constraint policy_settings_usage_report_check check (name <> 'usage_report' or value in ('on', 'off'));
