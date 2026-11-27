-- How Kuriko reaches a data source:
--   service    one credential from the secret manager (secret_ref), shared by everyone granted access
--   delegated  each person's own account, connected once; secret_ref is the OAuth client's secret
-- Both name a secret now (0001 had delegated sources without one).
do $$
declare c record;
begin
  for c in select conname from pg_constraint where conrelid = 'connectors'::regclass and contype = 'c' loop
    execute format('alter table connectors drop constraint %I', c.conname);
  end loop;
end $$;
alter table connectors add constraint connectors_credential_mode check (credential_mode in ('service', 'delegated'));
alter table connectors add constraint connectors_secret_ref check (secret_ref is not null);
