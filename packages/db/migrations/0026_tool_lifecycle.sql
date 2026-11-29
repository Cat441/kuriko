-- Archiving a tool, and removing it for good.
--
-- Archived (by its owner or an admin): nobody can open it, read or change its records, deploy,
-- publish or share it, and it's left out of every list. Everything stays, so restoring it puts it
-- back exactly as it was.
--
-- Removed: whoever runs Kuriko picks archived tools to remove with `kuriko tools remove`, which
-- deletes their revisions, images and sources in the cloud with their own rights (the gateway has
-- none that delete) and then their row here, which cascades to everything that references it.
alter table tools
  add column status      text not null default 'active' check (status in ('active', 'archived')),
  add column archived_at timestamptz,
  add column archived_by text,
  add check (status <> 'archived' or (archived_at is not null and archived_by is not null));

-- What's left of a tool once it's removed, so the audit log (which names tools by id, as text)
-- still reads and the id is never handed to another tool. Its address is retired too: a browser
-- may still hold the old tool's storage there. Retired addresses go to a new tool only when no
-- unused one is left and the cooldown has passed, and each browser's storage there is cleared the
-- first time it opens the new tool (apps/gateway/src/tools-proxy.ts).
create table removed_tools (
  id           text primary key,
  name         text not null,
  owner_email  text not null,
  origin_tag   text,
  origin       text,
  -- What went with it, as counted when it was removed.
  records      integer not null,
  deploys      integer not null,
  archived_by  text not null,
  archived_at  timestamptz not null,
  removed_by   text not null,
  removed_at   timestamptz not null default now()
);
create index on removed_tools (origin_tag);
