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

create table tickets (
  id int primary key,
  subject text not null,
  status text not null,
  customer_email text not null
);
insert into tickets values
  (101, 'Export is slow', 'open', 'ana@northwind.test'),
  (102, 'SSO login loop', 'pending', 'hank@globex.test');

create table invoices (
  id int primary key,
  customer text not null,
  amount int not null,
  paid boolean not null
);
insert into invoices values (9001, 'Globex', 18000, true), (9002, 'Northwind', 21000, false);

grant connect on database demo to demo_reader;
grant usage on schema public to demo_reader;
grant select on all tables in schema public to demo_reader;
