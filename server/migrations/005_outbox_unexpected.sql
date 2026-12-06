ALTER TABLE outbox ADD COLUMN unexpected_attempts int NOT NULL DEFAULT 0;
