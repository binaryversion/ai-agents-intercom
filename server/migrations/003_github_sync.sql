ALTER TABLE tasks
  ADD COLUMN repo text,
  ADD COLUMN issue_number int,
  ADD COLUMN issue_node_id text,
  ADD COLUMN item_id text UNIQUE,
  ADD COLUMN title text,
  ADD COLUMN body text,
  ADD COLUMN assignees text[] NOT NULL DEFAULT '{}',
  ADD COLUMN status text,
  ADD COLUMN priority text,
  ADD COLUMN size text,
  ADD COLUMN issue_state text,
  ADD COLUMN gh_updated_at timestamptz,
  ADD COLUMN in_project boolean NOT NULL DEFAULT false;

ALTER TABLE machines ADD COLUMN last_report_at timestamptz;

CREATE TABLE cards (
  task text PRIMARY KEY REFERENCES tasks(id),
  col text NOT NULL CHECK (col IN ('todo','ready','running','needs_you','done','archived')),
  done_target text NOT NULL DEFAULT 'pr-ready' CHECK (done_target IN ('none','local','draft-pr','pr-ready','merged')),
  harness text NOT NULL DEFAULT 'claude-code' CHECK (harness IN ('claude-code','codex')),
  model text,
  effort text,
  machine_id uuid REFERENCES machines(id),
  terminal text,
  agent_id uuid REFERENCES agents(id),
  branch text,
  warning text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE gh_comments (
  key text PRIMARY KEY,
  task text NOT NULL REFERENCES tasks(id),
  comment_id text,
  body text NOT NULL
);

CREATE TABLE outbox (
  id bigserial PRIMARY KEY,
  task text NOT NULL REFERENCES tasks(id),
  op text NOT NULL CHECK (op IN ('set_status','add_label','remove_label','comment_upsert','set_body')),
  args jsonb NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','done','failed')),
  attempts int NOT NULL DEFAULT 0,
  next_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_state_next_idx ON outbox(state, next_at);
CREATE INDEX outbox_task_idx ON outbox(task, id);

CREATE TABLE start_jobs (
  id uuid PRIMARY KEY,
  task text NOT NULL REFERENCES tasks(id),
  machine_id uuid NOT NULL REFERENCES machines(id),
  requested_by text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','taken','done','failed')),
  terminal text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  taken_at timestamptz
);
CREATE UNIQUE INDEX start_jobs_open_uniq ON start_jobs(task) WHERE state IN ('pending','taken');

CREATE TABLE machine_repos (
  machine_id uuid REFERENCES machines(id) ON DELETE CASCADE,
  repo text,
  PRIMARY KEY (machine_id, repo)
);

CREATE TABLE sync_state (
  key text PRIMARY KEY,
  value jsonb NOT NULL
);
