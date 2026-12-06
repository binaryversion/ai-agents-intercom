CREATE TABLE cleanup_jobs (
  id uuid PRIMARY KEY,
  task text NOT NULL REFERENCES tasks(id),
  machine_id uuid NOT NULL REFERENCES machines(id),
  terminal text,
  agent_id uuid,
  branch text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','taken','done','failed')),
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  taken_at timestamptz
);
CREATE INDEX cleanup_jobs_machine ON cleanup_jobs(machine_id, state);
