export type Column = 'todo' | 'ready' | 'running' | 'needs_you' | 'done' | 'archived';
type IssueState = 'open' | 'closed';

/** Board -> GitHub: the Status option a card's column writes, or null for no change. */
export function statusForCard(col: Column, doneTarget: string): string | null {
  switch (col) {
    case 'todo': return 'Backlog';
    case 'ready': return 'Ready';
    case 'running':
    case 'needs_you': return 'In progress';
    case 'done': return doneTarget === 'draft-pr' || doneTarget === 'pr-ready' ? 'In review' : 'Done';
    case 'archived': return null;
  }
}

const IDLE: Record<string, Column> = { 'Backlog': 'todo', 'Ready': 'ready', 'In progress': 'ready', 'In review': 'done', 'Done': 'done' };

/**
 * GitHub -> board. `cur` is the card's column (null for a new card), `prevState` the issue state last seen.
 * The caller invokes this when the item changed; `tellAgent` is the status message for a running/needs_you
 * card's agent. It is null for the echo of our own `In progress` write.
 */
export function columnFromGithub(
  cur: Column | null,
  gh: { status: string | null; state: IssueState },
  prevState: IssueState | null,
): { col: Column; tellAgent: string | null } {
  const finished = gh.state === 'closed' || gh.status === 'Done';
  const reopened = prevState === 'closed' && gh.state === 'open';
  const label = gh.status ?? 'no Status';

  if (cur === 'running' || cur === 'needs_you') {
    if (finished) {
      return { col: 'done', tellAgent: `The GitHub issue was ${gh.state === 'closed' ? 'closed' : 'moved to Done'} (Status: ${label}). The card moved to done; you were not stopped. Wrap up your work.` };
    }
    if (gh.status === 'In progress' && !reopened) return { col: cur, tellAgent: null };
    const what = reopened ? 'The GitHub issue was reopened' : `The GitHub Status changed to ${label}`;
    return { col: cur, tellAgent: `${what}. The card stays ${cur === 'running' ? 'running' : 'needs you'}.` };
  }

  if (reopened) return { col: 'todo', tellAgent: null };
  if (cur === 'archived') return { col: 'archived', tellAgent: null };
  if (finished) return { col: 'done', tellAgent: null };
  const mapped = gh.status === null ? undefined : IDLE[gh.status];
  return { col: mapped ?? cur ?? 'todo', tellAgent: null };
}
