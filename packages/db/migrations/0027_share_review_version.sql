-- A request to share a published tool with everyone names the version that was live when it was made,
-- as publishing and rolling back do, so approving it can't show everyone a version nobody reviewed.
-- Requests already waiting name none: they're turned into new ones by asking again.
alter table publish_reviews drop constraint publish_reviews_check;
alter table publish_reviews add check (kind = 'share' or deployment_id is not null);
