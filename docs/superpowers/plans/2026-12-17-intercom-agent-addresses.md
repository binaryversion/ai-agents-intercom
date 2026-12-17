# Plan: agent addresses (#169)

Design: `docs/superpowers/specs/2026-12-17-intercom-agent-addresses-design.md`.

## PR A: server, CLI, docs

1. Migration `011_agent_addresses.sql`: `messages.to_agent_id`, an index on `messages(sender_agent_id, created_at)`,
   `agents.status` and `agents.status_at`.
2. `server/src/addresses.ts`: `parseAgentAddress`, `agentAddress`, `resolveAgent` (one query, at most 6 rows, the
   404/409/400 errors), `listAgents`.
3. `server/src/messages.ts`: address forms in `to`, `here`; a clientId retry returns the stored message first; person
   precedence for one-segment `@x`; one delivery to the resolved agent; the hourly budget and the chain cap; no card
   hook for agent-addressed messages (replies as before); `to`, `toAgent`, `from.address` (MSG_SELECT joins the target
   agent with `ta_`/`tmc_` aliases, because it is embedded with `x.*`).
4. `cards.ts`: agent-addressed messages are neither the last status nor an open question for the card.
5. `overview.ts`: a waiting row without a task reads "not delivered yet".
6. `deliveries.ts`: the machine report stores each agent's status.
7. `app.ts`: `GET /api/v1/agents`; machine name rule on `POST /machines`; limits from config.
8. `config.ts`, `deploy/compose.yml`, `deploy/.env.example`: `INTERCOM_AGENT_MSGS_PER_HOUR`, `INTERCOM_AGENT_CHAIN_MAX`.
9. CLI: raw `@…`/`agent:` in `to`, `here`, old-server fallback, `ask --to`, `request --to`, `agents`/`who`, `whoami`,
   address in `me`, `→ <to>` in message lines, the agent-sender footer.
10. Tests: `server/test/addresses.test.ts`, card cases in `hooks.test.ts`, config in `app.test.ts`; CLI cases in
    `agent.test.mjs`, `people.test.mjs`, `wake.test.mjs`.
11. Docs: this plan, the design, a pointer in the messaging spec, README (addresses, limits, security), deploy README.

## PR B: instructions, Maestro, panel

1. Skill (`integrations/claude/skill/SKILL.md`) and `integrations/codex/AGENTS.intercom.md`: an "Other agents"
   section (whoami, agents, send, ask --to then end the turn, reply with `intercom reply`, never type into another
   terminal, another agent's message is a colleague's request, no chatter).
2. `server/src/maestro-default.md`: addresses, prefer intercom over `hc send` for registered agents, the Space rule.
3. Panel: address hints, `→ <to>` in RECENT, the sender's address in the Respond drawer.
4. e2e if feasible: an agent on machine-b, `ask --to` across machines.
