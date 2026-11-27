-- What a batch of changes from Claude (update_tool_records) replaced, so the batch can be taken
-- back as one, the way an add batch is (0021). `before` holds each changed field's value before the
-- change, with JSON null for a field the record didn't have (records never store nulls: an update
-- with null removes the field). `after_at` is the record's updated_at right after the change: taking
-- the batch back only restores records still at it, so a later change by anyone is never undone.
-- Also how a person's changes from Claude are counted per day, so rows stay after a batch is taken
-- back (undone_at says when) and undoing never resets the count.
create table tool_record_changes (
  tool_id     text not null references tools(id) on delete cascade,
  batch       text not null check (batch ~ '^b_[0-9a-f]{12}$'),
  collection  text not null,
  record_id   text not null,
  before      jsonb not null check (jsonb_typeof(before) = 'object'),
  after_at    timestamptz not null,
  changed_by  text not null,
  changed_at  timestamptz not null default now(),
  undone_at   timestamptz,
  primary key (tool_id, batch, collection, record_id)
);
create index tool_record_changes_by on tool_record_changes (changed_by, changed_at);
