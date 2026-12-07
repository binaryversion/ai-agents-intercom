-- The GitHub creation time of each issue (read by the sync; it never changes). Filled on the next sync for existing rows.
ALTER TABLE tasks ADD COLUMN gh_created_at timestamptz;
