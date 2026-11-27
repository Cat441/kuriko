-- Kuriko's admin pages check who's an admin on every page load, through SSO: the page sends the
-- person back through the IdP (silently while they're signed in there), which re-reads their groups.
-- Each round trip ends with one of these, good for that one page load only.
-- No foreign keys to Better Auth's tables: those are created after Kuriko's migrations run.
create table admin_checks (
  id            text primary key,          -- random, carried in the URL back from the IdP
  user_id       text not null,
  path          text not null,             -- the admin page it's for
  from_session  text not null,             -- the session that started it, revoked once it's used
  created_at    timestamptz not null default now(),
  used_at       timestamptz
);
create index on admin_checks (created_at);
