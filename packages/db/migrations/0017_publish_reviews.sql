-- An admin's review before anyone but an admin changes what the whole company sees (security
-- review S7): publishing a new version of an org-wide tool, rolling one back to a version the
-- company never saw, or making a published tool org-wide. The request waits here; an admin approves
-- it (the gateway then makes the change, as them) or turns it down. Making a tool private, or
-- anything on a private tool, never waits.
create table publish_reviews (
  id             text primary key check (id ~ '^r-[0-9a-f]{10}$'),
  tool_id        text not null references tools(id) on delete cascade,
  kind           text not null check (kind in ('publish', 'rollback', 'share')),
  -- What would go live; null for a share, which shows everyone the version that's live already.
  deployment_id  text references deployments(id) on delete cascade,
  requested_by   text not null,
  requested_at   timestamptz not null default now(),
  status         text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'superseded')),
  decided_by     text,
  decided_at     timestamptz,
  note           text check (note is null or length(note) <= 2000),
  check ((kind = 'share') = (deployment_id is null))
);
-- One waiting request per tool: a newer one supersedes it.
create unique index publish_reviews_one_pending on publish_reviews (tool_id) where status = 'pending';
create index publish_reviews_by_tool on publish_reviews (tool_id, requested_at desc);

-- Who each published version was live for, so rolling back to one the company has seen needn't
-- wait. Versions published before this are counted as seen by whoever the tool is shared with now.
alter table publications add column audience text not null default 'private' check (audience in ('private', 'org'));
update publications p set audience = t.visibility from tools t where t.id = p.tool_id;
