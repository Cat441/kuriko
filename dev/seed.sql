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
  }');

insert into access_groups (id, name) values
  ('sales', 'data:sales:read'),
  ('support', 'data:support:read'),
  ('finance', 'data:finance:read'),
  ('ops', 'data:ops:write');

insert into idp_group_links (access_group_id, idp_group, display_name) values
  ('sales', 'sales-team', 'Sales team'),
  ('support', 'support-team', 'Support team'),
  ('finance', 'finance-team', 'Finance team'),
  ('ops', 'ops-team', 'Ops team');

insert into grants (access_group_id, connector_id, resources, access, mask) values
  ('sales', 'demo-db', '{deals}', 'read', '{contact_email}'),
  ('support', 'demo-db', '{tickets}', 'read', '{}'),
  ('finance', 'demo-db', '{invoices,deals}', 'read', '{}'),
  -- Data access comes from team groups; kuriko-builders and kuriko-admins only decide roles.
  -- Ops reads repos and reads and files issues; support only reads issues.
  ('ops', 'github', '{repos}', 'read', '{}'),
  ('ops', 'github', '{issues}', 'write', '{}'),
  ('support', 'github', '{issues}', 'read', '{}');

