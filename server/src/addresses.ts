// Agent addresses (#169): how a message names one agent.
//
//   @owner/machine/sel   full form, the canonical address of an agent (e.g. @ana/laptop/t3)
//   @machine/sel         any owner on that machine
//   @sel                 a terminal on the sender's machine, or a task selector anywhere on the team
//                        (a person's login wins: @ana is the person ana)
//   agent:<id>           exact: a full agent id or a prefix of at least 8 hex digits
//
// sel is a terminal (t3) or a task selector: issue-42 (the agent on #42 of any repo) or adhoc-7.
// Matching is case-insensitive. Exactly one active agent other than the sender must match.
import { HttpError, type Auth } from './http.ts';
import { displayTask, type Queryable } from './tasks.ts';

export const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_SEGMENT = 64;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISSUE = /^issue-([1-9]\d*)$/i;
const ADHOC = /^adhoc-[1-9]\d*$/i;
export const ADDRESS_GRAMMAR = '@owner/machine/terminal, @machine/terminal, @terminal, @issue-N, @adhoc-N or agent:<id>';

export type ParsedAddress =
  | { kind: 'id'; id: string } // a full uuid, or 8-32 hex digits (a prefix)
  | { kind: 'path'; owner: string | null; machine: string | null; sel: string; oneSegment: boolean };

/** Null when `to` is not an agent address at all (no `@` or `agent:` prefix); throws 400 when it is one but malformed. */
export function parseAgentAddress(to: string): ParsedAddress | null {
  const bad = () => new HttpError(400, 'bad_request', `"${to}" is not an agent address: use ${ADDRESS_GRAMMAR}`);
  if (to.startsWith('agent:')) {
    const raw = to.slice(6).trim().toLowerCase();
    if (UUID.test(raw)) return { kind: 'id', id: raw };
    const hex = raw.replace(/-/g, '');
    if (/^[0-9a-f]{8,32}$/.test(hex)) return { kind: 'id', id: hex };
    throw bad();
  }
  if (!to.startsWith('@')) return null;
  const parts = to.slice(1).split('/');
  if (parts.length > 3 || parts.some((p) => !SEGMENT.test(p) || p.length > MAX_SEGMENT)) throw bad();
  const sel = parts[parts.length - 1];
  if (parts.length === 3) return { kind: 'path', owner: parts[0], machine: parts[1], sel, oneSegment: false };
  if (parts.length === 2) return { kind: 'path', owner: null, machine: parts[0], sel, oneSegment: false };
  return { kind: 'path', owner: null, machine: null, sel, oneSegment: true };
}

/** An agent's canonical address; `agent:<id8>` when a part cannot be written in an address (a machine name with a space). */
export function agentAddress(owner: string | null, machine: string | null, terminal: string | null, id: string): string {
  const ok = (s: string | null): s is string => typeof s === 'string' && SEGMENT.test(s) && s.length <= MAX_SEGMENT;
  return ok(owner) && ok(machine) && ok(terminal) ? `@${owner}/${machine}/${terminal}` : `agent:${shortId(id)}`;
}

export const shortId = (id: string) => String(id).replace(/-/g, '').slice(0, 8);

export type ResolvedAgent = {
  id: string; owner: string; task: string; terminal: string; harness: string; machineId: string; machine: string;
};

const AGENT_COLS = `a.id, a.owner, a.task, a.terminal, a.harness, a.machine_id, a.state, mc.name AS machine`;
const toResolved = (r: any): ResolvedAgent => ({
  id: r.id, owner: r.owner, task: r.task, terminal: r.terminal, harness: r.harness, machineId: r.machine_id, machine: r.machine,
});

function uuidBounds(hex: string): [string, string] {
  const h = (pad: string) => { const x = hex.padEnd(32, pad); return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`; };
  return [h('0'), h('f')];
}

const LIST_HINT = '`intercom agents` lists who can be addressed';

/**
 * Resolves a parsed address to the one active agent it names. senderAgentId is never a candidate; hereMachineId
 * (the sender's machine: an agent's own, or the hint a person's CLI sent) scopes a one-segment terminal.
 * Errors: 404 unknown_address, 409 ambiguous_address (with `candidates`), 400 when only the sender matches.
 */
export async function resolveAgent(
  c: Queryable,
  to: string,
  parsed: ParsedAddress,
  ctx: { senderAgentId: string | null; hereMachineId: string | null; defaultRepo: string | null },
): Promise<ResolvedAgent> {
  let rows: any[];
  if (parsed.kind === 'id') {
    const [lo, hi] = UUID.test(parsed.id) ? [parsed.id, parsed.id] : uuidBounds(parsed.id);
    rows = (await c.query(
      `SELECT ${AGENT_COLS} FROM agents a JOIN machines mc ON mc.id = a.machine_id
       WHERE a.id BETWEEN $1::uuid AND $2::uuid ORDER BY a.state, a.registered_at, a.id LIMIT 6`, [lo, hi])).rows;
    const active = rows.filter((r) => r.state === 'active');
    if (active.length === 0) {
      const why = rows.length > 0 ? `agent ${shortId(rows[0].id)} is gone (its session ended)` : `no agent ${to.slice(6)}`;
      throw new HttpError(404, 'unknown_address', `${why}; ${LIST_HINT}`);
    }
    rows = active;
  } else {
    const issue = ISSUE.exec(parsed.sel);
    const adhoc = ADHOC.test(parsed.sel) ? parsed.sel.toLowerCase() : null;
    // a one-segment terminal means one on the sender's machine (team-wide when the sender has none)
    const here = parsed.oneSegment ? ctx.hereMachineId : null;
    rows = (await c.query(
      `SELECT ${AGENT_COLS} FROM agents a JOIN machines mc ON mc.id = a.machine_id
       WHERE a.state = 'active'
         AND ($1::text IS NULL OR lower(a.owner) = lower($1))
         AND ($2::text IS NULL OR lower(mc.name) = lower($2))
         AND ((lower(a.terminal) = lower($3) AND ($4::uuid IS NULL OR a.machine_id = $4))
           OR ($5::text IS NOT NULL AND a.task LIKE '%#' || $5)
           OR ($6::text IS NOT NULL AND a.task = $6))
       ORDER BY a.registered_at, a.id LIMIT 6`,
      [parsed.owner, parsed.machine, parsed.sel, here, issue ? issue[1] : null, adhoc])).rows;
    if (rows.length === 0) {
      const where = parsed.oneSegment && here && !issue && !adhoc ? ' on your machine' : '';
      throw new HttpError(404, 'unknown_address', `no active agent at ${to}${where}; ${LIST_HINT}`);
    }
  }
  const others = rows.filter((r) => r.id !== ctx.senderAgentId);
  if (others.length === 0) throw new HttpError(400, 'bad_request', `${to} is you: an agent cannot message itself`);
  if (others.length === 1) return toResolved(others[0]);
  const candidates = others.map((r) => ({
    agentId: r.id,
    address: agentAddress(r.owner, r.machine, r.terminal, r.id),
    id: `agent:${shortId(r.id)}`,
    task: displayTask(r.task, ctx.defaultRepo),
    harness: r.harness,
  }));
  const list = candidates.map((x) => `${x.address} (${x.id}, on ${x.task})`).join(', ');
  throw new HttpError(409, 'ambiguous_address', `${to} matches several agents: ${list}; use a longer address or agent:<id>`, { candidates });
}

export type AgentEntry = {
  agentId: string; address: string; id: string; login: string; machine: string; machineId: string; terminal: string;
  harness: string; task: string; status: string | null; statusAt: string | null; lastSeenAt: string; registeredAt: string;
  label: string; you: boolean;
};

/** The addressable agents: every active agent on this server, oldest first. */
export async function listAgents(c: Queryable, auth: Auth, defaultRepo: string | null): Promise<AgentEntry[]> {
  if (auth.kind === 'machine') throw new HttpError(403, 'forbidden', 'machine tokens cannot list agents');
  const r = await c.query(
    `SELECT ${AGENT_COLS}, a.status, a.status_at, a.last_seen_at, a.registered_at
     FROM agents a JOIN machines mc ON mc.id = a.machine_id
     WHERE a.state = 'active' ORDER BY a.registered_at, a.id`);
  return r.rows.map((x) => {
    const task = displayTask(x.task, defaultRepo);
    return {
      agentId: x.id,
      address: agentAddress(x.owner, x.machine, x.terminal, x.id),
      id: `agent:${shortId(x.id)}`,
      login: x.owner,
      machine: x.machine,
      machineId: x.machine_id,
      terminal: x.terminal,
      harness: x.harness,
      task,
      status: x.status ?? null,
      statusAt: x.status_at ? new Date(x.status_at).toISOString() : null,
      lastSeenAt: new Date(x.last_seen_at).toISOString(),
      registeredAt: new Date(x.registered_at).toISOString(),
      label: `${x.owner}'s agent on ${task} (${x.harness}, ${x.machine}/${x.terminal})`,
      you: auth.kind === 'agent' && auth.agentId === x.id,
    };
  });
}
