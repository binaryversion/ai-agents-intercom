-- Team-wide settings people edit (start prompts, the Maestro prompt). A key without a row has its default, kept in
-- code (server/src/settings.ts).
CREATE TABLE settings (
  key text PRIMARY KEY,
  value text NOT NULL,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
