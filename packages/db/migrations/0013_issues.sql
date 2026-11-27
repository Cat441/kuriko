-- Feature requests and bug reports on a tool, kept like a repository's issues: one number sequence
-- per tool (shared by both kinds), a timeline of comments and open/close events, votes, and when
-- each person last read each issue (for unread badges).
create table tool_issues (
  tool_id    text not null references tools(id) on delete cascade,
  number     int not null check (number > 0),
  kind       text not null check (kind in ('feature', 'bug')),
  title      text not null check (length(title) between 1 and 200),
  body       text not null default '' check (length(body) <= 20000),
  labels     text[] not null default '{}',
  author     text not null,
  open       boolean not null default true,
  created_at timestamptz not null default now(),
  -- The latest comment or event, so lists can sort by activity and unread checks stay cheap.
  updated_at timestamptz not null default now(),
  updated_by text not null,
  primary key (tool_id, number)
);
create index tool_issues_list on tool_issues (tool_id, kind, open, number desc);

-- What happened after the issue was opened, in order. `comment` has a body; the others don't.
create table tool_issue_events (
  id         bigint generated always as identity primary key,
  tool_id    text not null,
  number     int not null,
  kind       text not null check (kind in ('comment', 'closed', 'reopened')),
  author     text not null,
  body       text check ((kind = 'comment') = (body is not null) and length(body) between 1 and 20000),
  at         timestamptz not null default now(),
  foreign key (tool_id, number) references tool_issues (tool_id, number) on delete cascade
);
create index tool_issue_events_timeline on tool_issue_events (tool_id, number, id);

create table tool_issue_votes (
  tool_id text not null,
  number  int not null,
  email   text not null,
  at      timestamptz not null default now(),
  primary key (tool_id, number, email),
  foreign key (tool_id, number) references tool_issues (tool_id, number) on delete cascade
);

create table tool_issue_reads (
  tool_id text not null,
  number  int not null,
  email   text not null,
  read_at timestamptz not null default now(),
  primary key (tool_id, number, email),
  foreign key (tool_id, number) references tool_issues (tool_id, number) on delete cascade
);
