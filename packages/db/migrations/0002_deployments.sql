-- One row per deploy of a tool: source upload -> build -> a preview revision. Publishing (moving
-- traffic) is separate. The upload URL itself is never stored; it is handed to the builder once.
create table deployments (
  id           text primary key,
  tool_id      text not null references tools(id) on delete cascade,
  created_by   text not null,
  state        text not null check (state in ('uploading', 'building', 'deploying', 'ready', 'failed')),
  source_id    text not null,
  upload_until timestamptz not null,
  build_id     text,
  image        text,
  revision_id  text,
  preview_url  text,
  error        text,
  log          text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index deployments_by_tool on deployments (tool_id, created_at desc);
