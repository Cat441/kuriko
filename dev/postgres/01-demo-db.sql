-- A stand-in for a customer's own database. Tools reach it only through the gateway, which
-- connects with a read-only role whose credentials live in the (local) secret manager.
create database demo;
\connect demo

create role demo_reader login password 'demo-reader-dev-only';

create table deals (
  id int primary key,
  company text not null,
  stage text not null,
  amount int not null,
  contact_email text not null
);
insert into deals values
  (1, 'Northwind', 'proposal', 42000, 'ana@northwind.test'),
  (2, 'Globex', 'won', 18000, 'hank@globex.test'),
  (3, 'Initech', 'discovery', 9500, 'peter@initech.test');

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
