-- Per-person connections: someone connects their own account to a delegated data source once, and
-- tools act as them there, so the source's own permissions apply. The token is encrypted with the
-- install's KMS key, bound to this person and source (decrypting it as anyone else fails), and only
-- the gateway can decrypt it. Removing the source from policy.yaml removes everyone's connection.
create table user_connections (
  email         text not null,
  connector_id  text not null references connectors(id) on delete cascade,
  token         bytea not null,
  account       text,            -- who they connected as there (e.g. their Notion email), for showing
  workspace     text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  primary key (email, connector_id)
);

-- A connect in progress: single use, ten minutes, and tied to the browser that started it.
create table connect_states (
  state_sha256  text primary key,
  email         text not null,
  connector_id  text not null references connectors(id) on delete cascade,
  expires_at    timestamptz not null
);
