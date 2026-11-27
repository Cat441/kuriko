-- The members of each team a tool is shared with, as the directory last said (Google Workspace,
-- where sign-in only reports the groups policy.yaml names, so a team only used for sharing would
-- never match). kuriko-web checks a team when it's shared, and again when it's more than a few
-- minutes old as people sign in, open a tool or load Kuriko (it holds Groups Reader); the gateway
-- reads the answer. A team with no check here counts as people's identity provider reports it at
-- sign-in (Okta, Entra and others send groups in the token).
create table team_checks (
  team        text primary key check (length(team) between 1 and 320),
  checked_at  timestamptz not null default now(),
  -- false: the directory has no such group (misspelt, renamed, deleted); nobody is in it.
  found       boolean not null,
  members     integer not null default 0 check (members >= 0)
);
create table team_members (
  team   text not null references team_checks(team) on delete cascade,
  email  text not null check (email = lower(email)),
  primary key (team, email)
);
create index team_members_by_email on team_members (email);
