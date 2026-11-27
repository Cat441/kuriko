-- Kuriko registry: who can reach which data, what tools exist, and what happened.
-- Credentials are never stored here. Service credentials are references into the customer's
-- own secret manager; per-user OAuth tokens (later) are stored encrypted with the customer's KMS key.

create table access_groups (
  id          text primary key,
  name        text not null unique,          -- e.g. data:sales:write
  created_at  timestamptz not null default now()
);

-- Which IdP groups confer an access group. `idp_group` is exactly what the IdP sends:
-- a name for Okta and Keycloak, usually an object ID for Entra.
create table idp_group_links (
  access_group_id  text not null references access_groups(id) on delete cascade,
  idp_group        text not null,
  display_name     text,
  primary key (access_group_id, idp_group)
);

-- Members of `idp_group` get at least `role`. Anyone matching no rule is a Viewer.
create table role_rules (
  idp_group     text primary key,
  role          text not null check (role in ('Viewer', 'Builder', 'Admin')),
  display_name  text
);

create table connectors (
  id               text primary key,
  name             text not null,
  kind             text not null,              -- postgres, hubspot, ...
  credential_mode  text not null check (credential_mode in ('service', 'delegated')),
  secret_ref       text,                       -- a reference, never the secret itself
  config           jsonb not null default '{}',
  -- Service connectors need a secret reference; delegated ones use each user's own token instead.
  check ((credential_mode = 'service') = (secret_ref is not null))
);

create table grants (
  id               bigint generated always as identity primary key,
  access_group_id  text not null references access_groups(id) on delete cascade,
  connector_id     text not null references connectors(id) on delete cascade,
  resources        text[] not null check (cardinality(resources) > 0),
  access           text not null check (access in ('read', 'write')),
  mask             text[] not null default '{}'
);
create index on grants (access_group_id);

create table tools (
  id           text primary key check (id ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  kind         text not null default 'app' check (kind in ('app', 'skill')),
  name         text not null,
  description  text not null,
  owner_email  text not null,
  -- private: owner (and admins) only. org: anyone whose grants cover the tool's needs.
  -- A 'team' stage arrives with the lifecycle work.
  visibility   text not null default 'private' check (visibility in ('private', 'org')),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create table tool_needs (
  tool_id       text not null references tools(id) on delete cascade,
  connector_id  text not null references connectors(id),
  resource      text not null,
  access        text not null check (access in ('read', 'write')),
  primary key (tool_id, connector_id, resource, access)
);

create table access_requests (
  id            bigint generated always as identity primary key,
  requester     text not null,
  connector_id  text not null,
  resource      text not null,
  access        text not null check (access in ('read', 'write')),
  reason        text not null,
  status        text not null default 'pending' check (status in ('pending', 'approved', 'denied')),
  created_at    timestamptz not null default now()
);

-- Append-only. Later: revoke update/delete from the app role so even the gateway can't rewrite it.
create table audit_events (
  id      bigint generated always as identity primary key,
  at      timestamptz not null default now(),
  actor   text not null,
  action  text not null,
  target  text not null,
  result  text not null check (result in ('allowed', 'masked', 'denied')),
  detail  text
);
create index on audit_events (at desc);
