-- Each tool's own records: small JSON documents in named collections, no schema to set up. Who
-- added and last changed a record is filled in by Kuriko, never by the tool.
create table tool_records (
  tool_id     text not null references tools(id) on delete cascade,
  collection  text not null check (collection ~ '^[a-z][a-z0-9_-]{0,39}$'),
  id          text not null,
  data        jsonb not null check (jsonb_typeof(data) = 'object'),
  created_by  text not null,
  created_at  timestamptz not null default now(),
  updated_by  text not null,
  updated_at  timestamptz not null default now(),
  primary key (tool_id, collection, id)
);
create index tool_records_recent on tool_records (tool_id, collection, created_at desc);
create index tool_records_data on tool_records using gin (data jsonb_path_ops);
