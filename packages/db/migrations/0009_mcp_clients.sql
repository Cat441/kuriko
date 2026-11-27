-- MCP clients people may sign in to Kuriko with (Claude Code, Codex, …), from policy.yaml's clients
-- section: a known client's name, or a client's metadata document URL. Sign-in checks this list on
-- every authorize and token request, so removing a client stops it within an access token's life.
-- Starts with the two clients installs allowed before the list was policy (Claude Code and Claude).
create table mcp_clients (
  client  text primary key
);
insert into mcp_clients (client) values ('claude-code'), ('claude');
