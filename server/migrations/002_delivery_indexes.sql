CREATE INDEX deliveries_message_idx ON deliveries(message_id);
CREATE INDEX deliveries_state_agent_idx ON deliveries(state, recipient_agent_id);
