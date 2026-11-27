-- Each tool's own address (origin), so one tool's pages can never act in another's: browsers keep
-- origins apart (cookies, scripts, storage). On Cloud Run it's a tag on the gateway's own service
-- (<tag>---kuriko-gateway-….run.app), locally <tag>.localhost. Both are null until the gateway has
-- made the address (at register_tool, or the first time someone opens the tool).
alter table tools add column origin_tag text unique check (origin_tag ~ '^t-[0-9a-f]{8}$');
alter table tools add column origin text unique;
