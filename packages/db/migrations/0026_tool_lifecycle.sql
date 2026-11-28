-- Archiving and deleting a tool.
--
-- Archived (by its owner or an admin): nobody can open it, read or change its records, deploy,
-- publish or share it, and it's left out of every list. Everything stays, so restoring it puts it
-- back exactly as it was.
--
-- Deleted (by an admin): closed the same way at once, and waiting for cleanup. An admin can still
-- undo it until whoever runs Kuriko runs `kuriko tools cleanup` (also part of `kuriko upgrade`),
-- which removes its revisions, images and sources in the cloud with their own rights (the gateway
-- has none that delete) and then its row here, which cascades to everything that references it.
alter table tools
  add column status      text not null default 'active' check (status in ('active', 'archived', 'deleted')),
  add column archived_at timestamptz,
  add column archived_by text,
  add column deleted_at  timestamptz,
  add column deleted_by  text,
  add check (status <> 'archived' or (archived_at is not null and archived_by is not null)),
  add check (status <> 'deleted' or (deleted_at is not null and deleted_by is not null));

-- What's left of a tool once cleanup has removed it, so the audit log (which names tools by id, as
-- text) still reads and the id is never handed to another tool. Its address is retired too: a
-- browser may still hold the old tool's storage there. Retired addresses go to a new tool only when
-- no unused one is left and the cooldown has passed, and each browser's storage there is cleared
-- the first time it opens the new tool (apps/gateway/src/tools-proxy.ts).
create table deleted_tools (
  id           text primary key,
  name         text not null,
  owner_email  text not null,
  origin_tag   text,
  origin       text,
  -- What went with it, as counted when it was removed.
  records      integer not null,
  deploys      integer not null,
  deleted_by   text not null,
  deleted_at   timestamptz not null,
  removed_by   text not null,
  removed_at   timestamptz not null default now()
);
create index on deleted_tools (origin_tag);
