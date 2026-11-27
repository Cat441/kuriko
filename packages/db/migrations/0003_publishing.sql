-- What a tool serves to the people it's shared with: the revision that's live, and where it runs.
-- Set by publish and rollback; null until the tool is first published.
alter table tools
  add column live_revision text,
  add column live_url      text,
  add column published_at  timestamptz;
