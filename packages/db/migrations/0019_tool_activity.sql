-- How each tool is used, for its Analytics page: one row per tool, person and day (UTC). The gateway
-- counts what passes through it (it sees every request to a tool) and adds to these rows every few
-- seconds; nothing inside a tool is recorded, only that someone used it and how.
--   opens    pages opened (navigations to the published version; owners' previews don't count)
--   actions  changes made through the tool: records added, changed or removed, rows written to data sources
--   minutes  minutes with any request from them, while the page was visible (the SDK checks in every 30s)
--   denied   tries to open it while it wasn't shared with them (someone who wants it)
create table tool_activity (
  tool_id   text not null references tools(id) on delete cascade,
  email     text not null,
  day       date not null,
  opens     integer not null default 0 check (opens >= 0),
  actions   integer not null default 0 check (actions >= 0),
  minutes   integer not null default 0 check (minutes >= 0),
  denied    integer not null default 0 check (denied >= 0),
  first_at  timestamptz not null,
  last_at   timestamptz not null,
  primary key (tool_id, day, email)
);
-- Who's here now: the newest rows of one tool.
create index tool_activity_recent on tool_activity (tool_id, last_at desc);

-- analytics: people (default) | teams | off. Who sees a tool's usage: owners and admins see people
-- and everyone else teams; everyone sees only teams; or nobody, with nothing recorded.
alter table policy_settings
  drop constraint policy_settings_name_check,
  add constraint policy_settings_name_check check (name in ('reviews', 'analytics')),
  add constraint policy_settings_analytics_check check (name <> 'analytics' or value in ('people', 'teams', 'off'));
