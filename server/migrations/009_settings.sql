-- Team-wide settings people edit (start prompts, the Maestro prompt). A key without a row has its default, kept in
-- code (server/src/settings.ts).
CREATE TABLE settings (
  key text PRIMARY KEY,
  value text NOT NULL,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Every write to a setting, append-only: value is null for a reset.
CREATE TABLE settings_history (
  id bigserial PRIMARY KEY,
  key text NOT NULL,
  value text,
  action text NOT NULL CHECK (action IN ('set', 'reset')),
  by_login text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX settings_history_key_at ON settings_history (key, at DESC, id DESC);
