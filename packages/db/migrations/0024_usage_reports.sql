-- The daily usage report kuriko-web sends Kuriko (docs/telemetry.md): one row a day, holding the
-- report exactly as sent, so admins can see everything that left the install. kuriko-web's alone.
create table usage_reports (
  day          date primary key,
  -- The request body, byte for byte. A retry sends this again, not a fresh count.
  body         text not null,
  attempted_at timestamptz not null default now(),
  sent_at      timestamptz,
  -- Why the last try didn't get through, if it didn't.
  error        text
);
