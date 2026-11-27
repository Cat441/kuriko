-- What a deploy changed, in the builder's words (like a commit message), and every time a tool's
-- live version moved: publish and rollback, by whom. The tool's live_* columns are the latest row.
alter table deployments add column message text check (length(message) <= 200);

create table publications (
  id             bigint generated always as identity primary key,
  tool_id        text not null references tools(id) on delete cascade,
  deployment_id  text not null references deployments(id) on delete cascade,
  revision_id    text not null,
  kind           text not null check (kind in ('publish', 'rollback')),
  by_email       text not null,
  at             timestamptz not null default now()
);
create index publications_by_tool on publications (tool_id, at desc);

-- Tools published before this history existed.
insert into publications (tool_id, deployment_id, revision_id, kind, by_email, at)
select t.id, d.id, d.revision_id, 'publish', t.owner_email, coalesce(t.published_at, now())
from tools t join deployments d on d.tool_id = t.id and d.revision_id = t.live_revision;
