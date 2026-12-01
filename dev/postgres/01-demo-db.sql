-- A stand-in for a customer's own database. Tools reach it only through the gateway, which
-- connects with a read-only role whose credentials live in the (local) secret manager.
create database demo;
\connect demo

create role demo_reader login password 'demo-reader-dev-only';

create table deals (
  id int primary key,
  company text not null,
  stage text not null, -- discovery, demo, proposal, negotiation, won, lost
  amount int not null,
  contact_email text not null,
  owner_email text not null,
  close_date date not null, -- expected for open deals (some have slipped past it), actual for won and lost
  created_on date not null
);
-- Dates are relative to today, so the pipeline is always current: won and lost deals in the last
-- months, open ones closing over the next six (a few already overdue).
insert into deals values
  (1, 'Northwind', 'proposal', 42000, 'ana@northwind.test', 'dan@kuriko.test', current_date + 20, current_date - 60),
  (2, 'Globex', 'won', 18000, 'hank@globex.test', 'maya@kuriko.test', current_date - 35, current_date - 120),
  (3, 'Initech', 'discovery', 9500, 'peter@initech.test', 'dan@kuriko.test', current_date + 75, current_date - 10),
  (4, 'Umbrella', 'won', 18000, 'rae@umbrella.test', 'sam@kuriko.test', current_date - 29, current_date - 68),
  (5, 'Hooli', 'won', 90000, 'pat@hooli.test', 'sam@kuriko.test', current_date - 34, current_date - 180),
  (6, 'Soylent', 'won', 30000, 'alex@soylent.test', 'dan@kuriko.test', current_date - 227, current_date - 310),
  (7, 'Stark Industries', 'won', 8000, 'sam@starkindustries.test', 'sam@kuriko.test', current_date - 222, current_date - 259),
  (8, 'Wayne Enterprises', 'won', 90000, 'kim@wayneenterprises.test', 'sam@kuriko.test', current_date - 36, current_date - 139),
  (9, 'Wonka', 'won', 36500, 'alex@wonka.test', 'dan@kuriko.test', current_date - 28, current_date - 129),
  (10, 'Cyberdyne', 'won', 90000, 'lee@cyberdyne.test', 'maya@kuriko.test', current_date - 78, current_date - 177),
  (11, 'Tyrell', 'won', 8500, 'ash@tyrell.test', 'sam@kuriko.test', current_date - 97, current_date - 140),
  (12, 'Acme', 'won', 36000, 'pat@acme.test', 'dan@kuriko.test', current_date - 37, current_date - 139),
  (13, 'Vandelay', 'won', 6000, 'max@vandelay.test', 'sam@kuriko.test', current_date - 223, current_date - 352),
  (14, 'Pied Piper', 'lost', 18500, 'tay@piedpiper.test', 'maya@kuriko.test', current_date - 97, current_date - 165),
  (15, 'Massive Dynamic', 'lost', 12000, 'kim@massivedynamic.test', 'dan@kuriko.test', current_date - 152, current_date - 220),
  (16, 'Aperture', 'lost', 30500, 'pat@aperture.test', 'sam@kuriko.test', current_date - 119, current_date - 185),
  (17, 'Oscorp', 'lost', 36000, 'sam@oscorp.test', 'sam@kuriko.test', current_date - 112, current_date - 163),
  (18, 'Gringotts', 'lost', 75500, 'jo@gringotts.test', 'maya@kuriko.test', current_date - 112, current_date - 147),
  (19, 'Monsters Inc', 'lost', 45000, 'ash@monstersinc.test', 'sam@kuriko.test', current_date - 85, current_date - 158),
  (20, 'Dunder Mifflin', 'discovery', 60500, 'tay@dundermifflin.test', 'maya@kuriko.test', current_date + 123, current_date - 9),
  (21, 'Prestige Worldwide', 'discovery', 25000, 'sam@prestigeworldwide.test', 'maya@kuriko.test', current_date + 96, current_date - 23),
  (22, 'Bluth Company', 'discovery', 45000, 'alex@bluthcompany.test', 'sam@kuriko.test', current_date + 154, current_date - 1),
  (23, 'Sterling Cooper', 'discovery', 45500, 'lee@sterlingcooper.test', 'sam@kuriko.test', current_date + 73, current_date - 70),
  (24, 'Duff', 'discovery', 45500, 'alex@duff.test', 'maya@kuriko.test', current_date + 65, current_date - 1),
  (25, 'Nakatomi', 'discovery', 36000, 'max@nakatomi.test', 'dan@kuriko.test', current_date + 30, current_date - 98),
  (26, 'Virtucon', 'demo', 14000, 'kim@virtucon.test', 'maya@kuriko.test', current_date + 75, current_date - 72),
  (27, 'Spacely Sprockets', 'demo', 90500, 'sam@spacelysprockets.test', 'dan@kuriko.test', current_date + 89, current_date - 1),
  (28, 'Cogswell Cogs', 'demo', 30500, 'jo@cogswellcogs.test', 'maya@kuriko.test', current_date + 115, current_date - 1),
  (29, 'Ollivanders', 'demo', 60500, 'pat@ollivanders.test', 'sam@kuriko.test', current_date + 72, current_date - 1),
  (30, 'Krusty Krab', 'demo', 9000, 'jo@krustykrab.test', 'dan@kuriko.test', current_date + 34, current_date - 80),
  (31, 'Gekko & Co', 'demo', 12000, 'max@gekkoco.test', 'sam@kuriko.test', current_date + 21, current_date - 42),
  (32, 'Rekall', 'proposal', 14000, 'jo@rekall.test', 'maya@kuriko.test', current_date + 111, current_date - 1),
  (33, 'Weyland', 'proposal', 36500, 'jo@weyland.test', 'sam@kuriko.test', current_date + 106, current_date - 3),
  (34, 'Black Mesa', 'proposal', 45000, 'max@blackmesa.test', 'sam@kuriko.test', current_date + 179, current_date - 1),
  (35, 'Planet Express', 'proposal', 22500, 'rae@planetexpress.test', 'maya@kuriko.test', current_date + 1, current_date - 90),
  (36, 'Contoso', 'proposal', 45500, 'alex@contoso.test', 'dan@kuriko.test', current_date - 8, current_date - 64),
  (37, 'Fabrikam', 'negotiation', 25000, 'sam@fabrikam.test', 'maya@kuriko.test', current_date + 128, current_date - 1),
  (38, 'Tailspin', 'negotiation', 8000, 'tay@tailspin.test', 'dan@kuriko.test', current_date + 112, current_date - 1),
  (39, 'Litware', 'negotiation', 18000, 'sam@litware.test', 'dan@kuriko.test', current_date + 132, current_date - 1),
  (40, 'Proseware', 'negotiation', 9500, 'pat@proseware.test', 'sam@kuriko.test', current_date + 68, current_date - 22);

-- And 200 more, made up the same way every time (setseed): 20 kinds of company in 10 lines of business,
-- owned by dan, maya and sam, about a third won, a fifth lost and the rest open.
select setseed(0.42);
insert into deals
select
  i,
  p.name || ' ' || s.name,
  stage,
  (round((5000 + random() ^ 2 * 95000) / 500) * 500)::int,
  (array['alex', 'jo', 'kim', 'lee', 'max', 'pat', 'rae', 'sam', 'tay', 'ash'])[1 + (i % 10)] || '@' || lower(p.name || s.name) || '.test',
  (array['dan@kuriko.test', 'maya@kuriko.test', 'sam@kuriko.test'])[1 + (i % 3)],
  close_date,
  close_date - (20 + (random() * 160)::int)
from (
  select i, stage,
    case when stage in ('won', 'lost') then current_date - (5 + (random() * 355)::int) else current_date + (-15 + (random() * 195)::int) end as close_date
  from (
    select i, case
      when r < 0.33 then 'won' when r < 0.53 then 'lost' when r < 0.68 then 'discovery'
      when r < 0.80 then 'demo' when r < 0.91 then 'proposal' else 'negotiation' end as stage
    from (select i, random() as r from generate_series(41, 240) i) x
  ) y
) d
join lateral (select (array['Blue', 'North', 'Bright', 'Silver', 'Red', 'Iron', 'Oak', 'Summit', 'River', 'Pine',
  'Golden', 'Clear', 'Swift', 'Cedar', 'Harbor', 'Maple', 'Stone', 'Copper', 'Atlas', 'Nova'])[1 + ((i - 41) % 20)] as name) p on true
join lateral (select (array['Labs', 'Logistics', 'Health', 'Foods', 'Systems', 'Media', 'Energy', 'Retail', 'Analytics', 'Robotics'])[1 + ((i - 41) / 20)] as name) s on true;
-- A created date is never after today, even for a deal that's still open.
update deals set created_on = least(created_on, current_date - 1);

create table tickets (
  id int primary key,
  subject text not null,
  status text not null, -- open, pending, solved
  customer_email text not null,
  priority text not null default 'normal', -- low, normal, high, urgent
  area text not null default 'other', -- billing, sign-in, exports, integrations, performance, other
  assignee_email text,
  opened_at timestamptz not null default now(),
  solved_at timestamptz
);
insert into tickets (id, subject, status, customer_email, priority, area, assignee_email, opened_at) values
  (101, 'Export is slow', 'open', 'ana@northwind.test', 'high', 'exports', 'priya@kuriko.test', now() - interval '2 days'),
  (102, 'SSO login loop', 'pending', 'hank@globex.test', 'urgent', 'sign-in', 'priya@kuriko.test', now() - interval '1 day');

-- 180 more over the last 90 days, from the deals' contacts: most solved, the newest still open.
select setseed(0.17);
insert into tickets (id, subject, status, customer_email, priority, area, assignee_email, opened_at, solved_at)
select
  i,
  t.subject,
  case when age < interval '3 days' then 'open' when age < interval '8 days' and random() < 0.5 then 'pending' when random() < 0.9 then 'solved' else 'open' end,
  (select contact_email from deals where id = 1 + (i * 7) % 240),
  (array['low', 'normal', 'normal', 'normal', 'high', 'high', 'urgent'])[1 + (random() * 6)::int],
  t.area,
  (array['priya@kuriko.test', 'omar@kuriko.test', null])[1 + (i % 3)],
  now() - age,
  null
from (select i, (random() * 90 * interval '1 day') as age from generate_series(103, 282) i) g
join lateral (select * from (values
  ('Invoice shows the wrong amount', 'billing'), ('Can''t download last month''s invoice', 'billing'), ('Charged twice', 'billing'),
  ('SSO login loop', 'sign-in'), ('New starter can''t sign in', 'sign-in'), ('Locked out after password reset', 'sign-in'),
  ('Export is slow', 'exports'), ('CSV export missing columns', 'exports'), ('Scheduled export didn''t arrive', 'exports'),
  ('Salesforce sync stopped', 'integrations'), ('Slack alerts not posting', 'integrations'), ('Webhook returns 500', 'integrations'),
  ('Dashboard takes a minute to load', 'performance'), ('Search times out', 'performance'),
  ('How do I add a teammate?', 'other'), ('Feature request: dark mode', 'other')
) v(subject, area) offset (i * 13) % 16 limit 1) t on true;
-- Solved tickets were solved within a few days of being opened.
update tickets set solved_at = least(now(), opened_at + (1 + (id % 5)) * interval '17 hours') where status = 'solved';

create table invoices (
  id int primary key,
  customer text not null,
  amount int not null,
  paid boolean not null,
  deal_id int references deals(id),
  issued_on date,
  due_on date,
  paid_on date
);
insert into invoices (id, customer, amount, paid, deal_id, issued_on, due_on, paid_on) values
  (9001, 'Globex', 18000, true, 2, current_date - 33, current_date - 3, current_date - 10),
  (9002, 'Northwind', 21000, false, null, current_date - 40, current_date - 10, null);

-- Every other won deal is billed: in two halves for big ones (25,000 and up), or all at once. Net 30;
-- most invoices are paid, some late, and a few recent ones are still open or overdue.
select setseed(0.73);
insert into invoices (id, customer, amount, paid, deal_id, issued_on, due_on, paid_on)
select 9002 + row_number() over (order by d.id, part), d.company, d.amount / parts, false, d.id,
  d.close_date + (part - 1) * 90 + 2, d.close_date + (part - 1) * 90 + 32, null
from deals d
cross join lateral (select case when d.amount >= 25000 then 2 else 1 end as parts) n
cross join lateral generate_series(1, n.parts) part
where d.stage = 'won' and d.id not in (2) and d.close_date + (part - 1) * 90 + 2 <= current_date;
update invoices set paid = true, paid_on = least(current_date, due_on + (-20 + (random() * 35)::int))
where id > 9002 and (due_on < current_date - 20 or random() < 0.5);

create table campaigns (
  id int primary key,
  name text not null,
  channel text not null, -- email, paid search, social, events, webinar, content
  status text not null, -- planned, live, ended
  starts_on date not null,
  ends_on date not null,
  budget int not null,
  spend int not null,
  leads int not null,
  owner_email text not null
);
-- Two a month for the last year and the next quarter.
select setseed(0.31);
insert into campaigns
select i,
  (array['Spring launch', 'Webinar: internal tools', 'Retargeting', 'Customer stories', 'Partner day', 'Year-end offer',
    'Analyst report', 'Product tour', 'Ops summit booth', 'Newsletter push'])[1 + i % 10] || ' ' || to_char(starts_on, 'Mon YYYY'),
  (array['email', 'paid search', 'social', 'events', 'webinar', 'content'])[1 + (i * 7) % 6],
  case when starts_on > current_date then 'planned' when starts_on + length_days >= current_date then 'live' else 'ended' end,
  starts_on, starts_on + length_days, budget,
  case when starts_on > current_date then 0
    else (budget * least(1.0, (current_date - starts_on)::numeric / length_days) * (0.7 + random() * 0.45))::int end,
  case when starts_on > current_date then 0
    else (budget / (40 + random() * 160) * least(1.0, (current_date - starts_on)::numeric / length_days))::int end,
  (array['maya@kuriko.test', 'tariq@kuriko.test'])[1 + i % 2]
from (
  select i, (date_trunc('month', current_date) - interval '12 months' + ((i - 1) / 2) * interval '1 month' + ((i - 1) % 2) * interval '14 days')::date as starts_on,
    (14 + (random() * 30)::int) as length_days,
    (round((2000 + random() * 28000) / 500) * 500)::int as budget
  from generate_series(1, 30) i
) c;

grant connect on database demo to demo_reader;
grant usage on schema public to demo_reader;
grant select on all tables in schema public to demo_reader;
