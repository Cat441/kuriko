-- Sharing a tool with everyone without saying as what makes them viewers. Tools already registered
-- keep what they have: someone may have chosen it.
alter table tools alter column everyone_role set default 'viewer';
