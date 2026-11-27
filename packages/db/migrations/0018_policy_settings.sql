-- Install-wide settings from policy.yaml that aren't roles, sources, grants or clients. One row per
-- setting; a missing row is the default. Written only by kuriko policy apply (the migrate job).
--   reviews: org-wide (default) | off. Whether a change everyone would see waits for an admin
--            (security review S7: a non-admin publishing an org-wide tool, or sharing a published one).
create table policy_settings (
  name   text primary key check (name in ('reviews')),
  value  text not null,
  check (name <> 'reviews' or value in ('org-wide', 'off'))
);
