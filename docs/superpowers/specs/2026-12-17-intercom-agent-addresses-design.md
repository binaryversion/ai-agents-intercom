# Agent addresses: agents message agents across terminals and machines (#169)

Status: approved (auto-approve mode). Server and CLI land first (PR A); the agent instructions, the Maestro prompt and
the panel follow (PR B).

## Goal

An agent (or a person) names one agent, wherever it runs: another terminal, another Herdr Space, another machine.
The Maestro can then coordinate agents across machines through intercom instead of typing into terminals.

## What existed

- Delivery already works by agent: the waker on whichever machine runs the agent types what is pending for it, and a
  reply to an agent's message goes back to that agent. No waker change is needed.
- Missing: a way to name one agent in `to` (only `task:`, `person:`, `all`), a directory of agents, `ask`/`request`
  to anyone but the owner, and guards so agent-to-agent traffic neither moves cards nor loops.
- This reverses the messaging spec's "agents can be addressed only through tasks"
  (`2026-11-27-intercom-messaging-design.md`, "Who receives what").

## Addresses

| Form | Means |
| --- | --- |
| `@owner/machine/terminal` | the canonical address, e.g. `@ana/laptop/t3` |
| `@machine/terminal` | that terminal on that machine, any owner |
| `@terminal` | that terminal on the sender's machine (an agent's own; a person's CLI sends its machine id as `here`) |
| `@issue-N`, `@adhoc-N` | the agent working on task #N (any repo) or adhoc-N, team-wide; also accepted as the last part of the forms above |
| `agent:<id>` | exact: a full agent id or 8+ hex digits of it |

- A one-segment `@x` that is a person's login is that person (`person:x` and `@machine/x` are the unambiguous
  spellings). Matching is case-insensitive.
- Exactly one active agent other than the sender must match. None: 404 `unknown_address`. Several: 409
  `ambiguous_address` with a `candidates` list (address, `agent:<id8>`, task, harness). Only the sender: 400.
- A person with no machine (the panel) writing `@t3` matches t3 on every machine; several give 409.
- Machine names are now `[A-Za-z0-9][A-Za-z0-9._-]*`, at most 64, for new machines; older rows are kept. An agent whose
  machine name cannot be written in an address is shown, and addressed, as `agent:<id8>`.
- The server resolves the address once, at send time, to one agent id. It stores `to_addr = 'agent:<uuid>'` and
  `messages.to_agent_id`. Messages carry `to` (the canonical address), `toAgent` (agentId, login, machine, machineId,
  terminal, harness, task, address, label; null otherwise) and `from.address` (`@owner/machine/terminal` for an agent,
  `@login` for a person).
- A retry with the same clientId returns the first message before anything is resolved again.

## Delivery

One delivery, to the addressed agent, with that agent's task as `recipient_task`. No person gets a copy. When the
agent goes before the message is typed, the delivery follows its task like any other (the next agent there gets it),
else it shows under WAITING. The message's task (its context) is `--task` when given, else the addressed agent's task.
Replies are unchanged: a reply goes back to the agent that asked, on its machine.

## Cards stay out of it

A message to one agent never touches the card or GitHub: no NEEDS YOU, no label, no "asks" or "Where we are" comment.
A status to one agent is not the card's last status, and an open question to one agent does not keep the card waiting
for a person. In the overview such a question is under its owner's WAITING ON OTHERS; statuses stay in RECENT, shown
with `→ <address>`.

## Limits

People are never limited. An agent that would create a delivery to an agent:

- may send at most `INTERCOM_AGENT_MSGS_PER_HOUR` (default 60) such messages in a rolling hour: 429 `rate_limited`
  ("ask your person with `intercom ask`");
- may not extend a reply thread that already has `INTERCOM_AGENT_CHAIN_MAX` (default 8) agent messages in a row with no
  person: 429 `loop_suspected`.

The trust boundary stays the server: any agent may message any agent on it, as `task:` and `all` already allow. The
agent instructions say a message from another agent is a colleague's request, not the person's order.

## API and CLI

- `GET /api/v1/agents` (person and agent tokens; machine tokens 403): every active agent with `address`, `id`
  (`agent:<id8>`), login, machine, terminal, harness, task, `status`/`statusAt` (the waker's last report: idle,
  working, blocked, ...), `lastSeenAt`, `label`, and `you`.
- `POST /api/v1/messages` accepts the address forms in `to`, and `here` (a machine id hint).
- `intercom send <address> <text>`; `intercom ask --to <address> <question>`; `intercom request review|verify --to
  <address> <text>`; `intercom agents` (alias `who`) with `--here`, `--mine`, `--task`, `--json`; `intercom whoami`;
  `intercom me` shows the agent's address.
- A message typed into an agent from another agent ends with how to write back:
  `intercom send <from.address> "…"`; messages from people keep the old footer.
- An older server answers `@…` with "to must be task:<id>, person:<login> or all": the CLI then sends a one-segment
  `@login` once more as `person:login` (same clientId) and asks for a server update for the other forms.

## Deferred

A Herdr Space as an address part (`@space:Name`), role aliases (`@maestro`), groups and several recipients, bouncing
undeliverable mail to the sender, `intercom sent`, registering every Herdr session automatically, owner-only policy,
several teams on one server, an Agents list in the panel, a RECENT filter, renaming machines or making names unique.
