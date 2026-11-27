-- Row rules: a grant can cover only some rows of what it grants (policy.yaml: rows), e.g.
-- { "rep_email": "$me" } or { "stage": ["won", "lost"] }. Null: every row. See packages/access/src/rows.ts.
alter table grants add column rows jsonb;
