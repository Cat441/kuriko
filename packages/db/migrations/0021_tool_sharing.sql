-- Who a tool is shared with, beyond everyone (tools.visibility = 'org'): people by email, and teams
-- (identity-provider groups, exactly as the IdP sends them). Each is a viewer, who reads the tool's
-- records, or an editor, who also adds, changes and removes them. Set by the tool's owner, not in
-- policy.yaml, which stays the ceiling: whatever a tool is shared as, someone sees it only if their
-- data grants cover every source it reads (packages/access, toolRole).
create table tool_shares (
  tool_id   text not null references tools(id) on delete cascade,
  kind      text not null check (kind in ('person', 'team')),
  who       text not null check (length(who) between 1 and 320),
  role      text not null check (role in ('viewer', 'editor')),
  added_by  text not null,
  added_at  timestamptz not null default now(),
  primary key (tool_id, kind, who),
  check (kind <> 'person' or who = lower(who))
);

-- What everyone may do with a tool shared with everyone. Editors, as every shared tool was before.
alter table tools add column everyone_role text not null default 'editor' check (everyone_role in ('viewer', 'editor'));

-- Records Claude added in one call (add_tool_records), so the batch can be taken back as one, and
-- so a person's adds from Claude can be counted per day.
alter table tool_records add column batch text check (batch is null or batch ~ '^b_[0-9a-f]{12}$');
create index tool_records_batch on tool_records (tool_id, batch) where batch is not null;
create index tool_records_claude_by on tool_records (created_by, created_at) where batch is not null;
