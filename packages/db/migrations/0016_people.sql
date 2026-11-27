-- Who holds each email address. Kuriko keys people's things on their email (tools they own, their
-- own connections), so an address given to someone new must not inherit what the last holder had.
-- user_id is kuriko-web's id for the person (the `sub` of every token it signs), and kuriko-web
-- never links a new sign-in identity to an existing one, so a new holder always has a new id.
-- The gateway binds an address to the first id it sees with it and refuses any other, until
-- `kuriko person remove` marks the holder removed; the next holder's first token then takes it.
create table people (
  email       text primary key check (email = lower(email)),
  user_id     text not null,
  since       timestamptz not null default now(),
  removed_at  timestamptz,
  removed_by  text
);
