-- The fields each of a tool's collections holds, declared by its owner in register_tool:
--   { "<collection>": { "fields": { "<field>": "string" | "number" | "boolean" | "date" | "list" | ["a", "b"] },
--                       "required": ["<field>", ...] } }
-- A collection named here only takes records that fit (from the tool's pages and from Claude), and
-- Claude learns its shape from it even while it's empty. Collections not named here take any fields.
-- Checked by the gateway (apps/gateway/src/collections.ts), not by the database.
alter table tools add column collections jsonb not null default '{}'::jsonb;
