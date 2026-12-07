-- GitHub labels of each issue, and the colour of each label per repo (read by the sync).
ALTER TABLE tasks ADD COLUMN labels text[] NOT NULL DEFAULT '{}';
CREATE TABLE repo_labels (
  repo        text NOT NULL,
  name        text NOT NULL,
  color       text NOT NULL DEFAULT 'ededed',
  description text,
  PRIMARY KEY (repo, name)
);
