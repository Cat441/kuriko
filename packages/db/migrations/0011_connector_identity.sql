-- How Kuriko reaches a data source:
--   service    one credential from the secret manager (secret_ref), shared by everyone granted access
--   identity   Kuriko's own cloud identity, given access to just that data (BigQuery): no secret at all
--   delegated  each person's own account, connected once; secret_ref is the OAuth client's secret
alter table connectors drop constraint connectors_credential_mode;
alter table connectors drop constraint connectors_secret_ref;
alter table connectors add constraint connectors_credential_mode check (credential_mode in ('service', 'identity', 'delegated'));
alter table connectors add constraint connectors_secret_ref check ((credential_mode = 'identity') = (secret_ref is null));
