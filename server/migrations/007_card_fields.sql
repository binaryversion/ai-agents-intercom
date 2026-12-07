-- When a card entered its current column, and the sub-issue progress of each issue.
ALTER TABLE cards ADD COLUMN col_since timestamptz NOT NULL DEFAULT now();
UPDATE cards SET col_since = updated_at;
ALTER TABLE tasks ADD COLUMN sub_total int, ADD COLUMN sub_done int;
