-- Agent addresses (#169): a message can name one agent (`@ana/laptop/t3`, `agent:<id>`). to_addr holds
-- 'agent:<uuid>' and to_agent_id the same agent, resolved once at send time (deliveries follow the task when it goes).
ALTER TABLE messages ADD COLUMN to_agent_id uuid NULL;
-- the per-agent hourly budget counts what one agent sent recently
CREATE INDEX messages_sender_agent_idx ON messages(sender_agent_id, created_at DESC) WHERE sender_agent_id IS NOT NULL;
-- the waker's last word on each agent (idle, working, blocked, ...), shown by `intercom agents`
ALTER TABLE agents ADD COLUMN status text NULL;
ALTER TABLE agents ADD COLUMN status_at timestamptz NULL;
