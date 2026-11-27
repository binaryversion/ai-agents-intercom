CREATE TABLE persons (
  login text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE machines (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  created_by text NOT NULL REFERENCES persons(login),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE tasks (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE SEQUENCE adhoc_seq;

CREATE TABLE agents (
  id uuid PRIMARY KEY,
  owner text NOT NULL REFERENCES persons(login),
  task text NOT NULL REFERENCES tasks(id),
  machine_id uuid NOT NULL REFERENCES machines(id),
  terminal text NOT NULL,
  harness text NOT NULL,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','gone')),
  registered_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agents_task_idx ON agents(task, state);
CREATE INDEX agents_machine_idx ON agents(machine_id, state);

CREATE TABLE tokens (
  hash text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('person','agent','machine')),
  login text NOT NULL REFERENCES persons(login),
  agent_id uuid NULL REFERENCES agents(id) ON DELETE CASCADE,
  machine_id uuid NULL REFERENCES machines(id) ON DELETE CASCADE,
  expires_at timestamptz NULL,
  last_used_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE messages (
  id uuid PRIMARY KEY,
  client_id text NOT NULL,
  sender_login text NOT NULL,
  sender_agent_id uuid NULL,
  to_addr text NOT NULL,
  kind text NOT NULL,
  subkind text NULL,
  body text NOT NULL,
  task text NULL,
  reply_to uuid NULL REFERENCES messages(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz NULL,
  closed_by text NULL,
  CONSTRAINT messages_sender_client_uniq UNIQUE NULLS NOT DISTINCT (sender_login, sender_agent_id, client_id)
);
CREATE INDEX messages_task_idx ON messages(task, created_at DESC);
CREATE INDEX messages_created_idx ON messages(created_at DESC);

CREATE TABLE deliveries (
  id uuid PRIMARY KEY,
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  recipient_login text NULL,
  recipient_agent_id uuid NULL,
  recipient_task text NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','delivered','read')),
  claimed_until timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz NULL
);
CREATE INDEX deliveries_login_idx ON deliveries(recipient_login, state);
CREATE INDEX deliveries_agent_idx ON deliveries(recipient_agent_id, state);
CREATE INDEX deliveries_task_idx ON deliveries(recipient_task, state);
