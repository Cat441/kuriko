-- Dev policy matching the Keycloak realm in dev/keycloak. Safe to re-run.
-- Callers run it inside one transaction (see dev/seed.ts).

delete from grants; delete from idp_group_links; delete from role_rules;
delete from tool_needs; delete from tools; delete from access_groups; delete from connectors;

insert into role_rules (idp_group, role, display_name) values
  ('kuriko-builders', 'Builder', 'Kuriko builders'),
  ('kuriko-admins', 'Admin', 'Kuriko admins');

insert into connectors (id, name, kind, credential_mode, secret_ref, config) values
  ('demo-db', 'Demo database', 'postgres', 'service', 'connectors/demo-db', '{"schema": "public"}'),
  -- Per-person: each person connects their own GitHub account (OAuth) and tools see what they can.
  -- The client id is a placeholder: to connect for real, make a GitHub OAuth App with callback
  -- http://localhost:3939/connect/callback, put its id here and its secret in dev/secrets.local.json.
  ('github', 'GitHub', 'api', 'delegated', 'connectors/github-oauth', '{
    "base_url": "https://api.github.com",
    "headers": { "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    "resources": {
      "repos": { "path": "/user/repos?per_page=100&sort=updated", "next": "link" },
      "issues": {
        "path": "/repos/kuriko-dev/demo/issues?state=open&per_page=100",
        "next": "link",
        "add": { "path": "/repos/kuriko-dev/demo/issues" }
      }
    },
    "oauth": {
      "authorize_url": "https://github.com/login/oauth/authorize",
      "token_url": "https://github.com/login/oauth/access_token",
      "client_id": "kuriko-dev-placeholder",
      "scopes": ["repo"]
    }
  }'),
  -- An API source that works with no account: the Demo CRM (dev/demo-crm.ts), which docker compose
  -- runs. Named as a real API is; only the local cloud's gateway sends that name to this machine
  -- (apps/gateway/src/demo-crm.ts). Contacts' values are nested under properties, as HubSpot's are:
  -- fields gives them plain names, and tools can add, change and remove contacts.
  ('crm', 'Demo CRM', 'api', 'service', 'connectors/demo-crm', '{
    "base_url": "https://crm.demo.kuriko.test/v1",
    "resources": {
      "contacts": {
        "path": "/contacts?limit=100",
        "rows": "results",
        "next": { "cursor": "paging.next.after", "param": "after" },
        "fields": {
          "id": "id", "first_name": "properties.firstname", "last_name": "properties.lastname",
          "email": "properties.email", "phone": "properties.phone", "job_title": "properties.jobtitle",
          "company": "properties.company", "stage": "properties.lifecycle_stage", "owner": "properties.owner",
          "last_contacted": "properties.last_contacted", "updated_at": "updatedAt"
        },
        "add": { "path": "/contacts", "body": { "properties": {
          "firstname": "$row.first_name", "lastname": "$row.last_name", "email": "$row.email", "phone": "$row.phone",
          "jobtitle": "$row.job_title", "company": "$row.company", "lifecycle_stage": "$row.stage",
          "owner": "$row.owner", "last_contacted": "$row.last_contacted"
        } } },
        "item": { "path": "/contacts/{id}" },
        "update": { "path": "/contacts/{id}", "body": { "properties": {
          "firstname": "$row.first_name", "lastname": "$row.last_name", "email": "$row.email", "phone": "$row.phone",
          "jobtitle": "$row.job_title", "company": "$row.company", "lifecycle_stage": "$row.stage",
          "owner": "$row.owner", "last_contacted": "$row.last_contacted"
        } } },
        "remove": { "path": "/contacts/{id}" },
        "params": { "id": "[0-9]{1,10}" }
      },
      "companies": {
        "path": "/companies?limit=100",
        "rows": "results",
        "next": { "cursor": "paging.next.after", "param": "after" },
        "fields": {
          "id": "id", "name": "properties.name", "domain": "properties.domain", "industry": "properties.industry",
          "city": "properties.city", "employees": "properties.employees"
        }
      }
    }
  }');

insert into access_groups (id, name) values
  ('sales', 'data:sales:read'),
  ('support', 'data:support:read'),
  ('finance', 'data:finance:read'),
  ('ops', 'data:ops:write'),
  ('marketing', 'data:marketing:read');

insert into idp_group_links (access_group_id, idp_group, display_name) values
  ('sales', 'sales-team', 'Sales team'),
  ('support', 'support-team', 'Support team'),
  ('finance', 'finance-team', 'Finance team'),
  ('ops', 'ops-team', 'Ops team'),
  ('marketing', 'marketing-team', 'Marketing team');

insert into grants (access_group_id, connector_id, resources, access, mask) values
  ('sales', 'demo-db', '{deals}', 'read', '{contact_email}'),
  ('support', 'demo-db', '{tickets}', 'read', '{}'),
  ('finance', 'demo-db', '{invoices,deals}', 'read', '{}'),
  -- Data access comes from team groups; kuriko-builders and kuriko-admins only decide roles.
  -- Ops reads repos and reads and files issues; support only reads issues.
  ('ops', 'github', '{repos}', 'read', '{}'),
  ('ops', 'github', '{issues}', 'write', '{}'),
  ('support', 'github', '{issues}', 'read', '{}'),
  ('marketing', 'demo-db', '{campaigns}', 'read', '{}'),
  -- The Demo CRM: sales and support read every contact; finance reads companies only.
  ('sales', 'crm', '{contacts,companies}', 'read', '{}'),
  ('support', 'crm', '{contacts,companies}', 'read', '{}'),
  ('finance', 'crm', '{companies}', 'read', '{}'),
  -- Ops may change any contact.
  ('ops', 'crm', '{contacts}', 'write', '{}');

-- A row rule: sales people add, change and remove only contacts they own (dan and sam edit their own;
-- maya, in ops too, may change anyone''s). Kuriko reads the contact first and checks it, before and after.
insert into grants (access_group_id, connector_id, resources, access, mask, rows) values
  ('sales', 'crm', '{contacts}', 'write', '{}', '{"owner": "$me"}');

