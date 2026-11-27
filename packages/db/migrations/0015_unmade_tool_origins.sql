-- Tool addresses now come from a pool Terraform makes beforehand. A build before that claimed a tag
-- first and made the address after; where making it failed, the tag was claimed but never made.
-- Let those tools claim one from the pool instead.
update tools set origin_tag = null where origin is null;
