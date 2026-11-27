-- Access policy can come from a file (policy.yaml in the installs repo), applied with `kuriko policy apply`.
-- Each apply is recorded here. Once an install has one, the file is the only way to change access:
-- admin tools that change it point to the file instead.
create table policy_applies (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  applied_by  text not null,
  sha256      text not null,               -- of the normalized policy, to tell whether the install still matches
  policy      jsonb not null,
  changes     jsonb not null
);
