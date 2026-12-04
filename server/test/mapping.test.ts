import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statusForCard, columnFromGithub, type Column } from '../src/mapping.ts';

test('mapping: statusForCard covers every column and target', () => {
  const rows: [Column, string, string | null][] = [
    ['todo', 'pr-ready', 'Backlog'],
    ['ready', 'pr-ready', 'Ready'],
    ['running', 'pr-ready', 'In progress'],
    ['needs_you', 'merged', 'In progress'],
    ['done', 'draft-pr', 'In review'],
    ['done', 'pr-ready', 'In review'],
    ['done', 'none', 'Done'],
    ['done', 'local', 'Done'],
    ['done', 'merged', 'Done'],
    ['archived', 'pr-ready', null],
  ];
  for (const [col, target, want] of rows) assert.equal(statusForCard(col, target), want, `${col}/${target}`);
});

test('mapping: columnFromGithub for a new card and an idle card', () => {
  const open = (status: string | null) => ({ status, state: 'open' as const });
  const cases: [string | null, Column][] = [
    ['Backlog', 'todo'], ['Ready', 'ready'], ['In progress', 'ready'], ['In review', 'done'], ['Done', 'done'], [null, 'todo'],
  ];
  for (const [status, want] of cases) {
    assert.deepEqual(columnFromGithub(null, open(status), null), { col: want, tellAgent: null }, `new ${status}`);
  }
  assert.equal(columnFromGithub('ready', open('Backlog'), 'open').col, 'todo');
  assert.equal(columnFromGithub('todo', open('Ready'), 'open').col, 'ready');
  assert.equal(columnFromGithub('done', open('In progress'), 'open').col, 'ready');
  assert.equal(columnFromGithub('ready', open(null), 'open').col, 'ready', 'no status keeps the column');
  assert.equal(columnFromGithub('ready', { status: 'Ready', state: 'closed' }, 'open').col, 'done', 'closed');
  assert.equal(columnFromGithub(null, { status: 'Ready', state: 'closed' }, null).col, 'done', 'new closed');
  assert.equal(columnFromGithub('done', open('Done'), 'closed').col, 'todo', 'reopened');
  assert.equal(columnFromGithub('archived', open('Ready'), 'open').col, 'archived');
  assert.equal(columnFromGithub('archived', open('Backlog'), 'closed').col, 'todo', 'archived card reopened');
});

test('mapping: running card keeps its column on In review, moves to done on close, and tells the agent', () => {
  for (const cur of ['running', 'needs_you'] as const) {
    const review = columnFromGithub(cur, { status: 'In review', state: 'open' }, 'open');
    assert.equal(review.col, cur);
    assert.match(review.tellAgent ?? '', /In review/);
    const backlog = columnFromGithub(cur, { status: 'Backlog', state: 'open' }, 'open');
    assert.equal(backlog.col, cur);
    assert.ok(backlog.tellAgent);
    const closed = columnFromGithub(cur, { status: 'In progress', state: 'closed' }, 'open');
    assert.equal(closed.col, 'done');
    assert.match(closed.tellAgent ?? '', /closed/i);
    const doneStatus = columnFromGithub(cur, { status: 'Done', state: 'open' }, 'open');
    assert.equal(doneStatus.col, 'done');
    assert.ok(doneStatus.tellAgent);
    const reopened = columnFromGithub(cur, { status: 'In progress', state: 'open' }, 'closed');
    assert.equal(reopened.col, cur);
    assert.match(reopened.tellAgent ?? '', /reopened/i);
    // echo of our own In progress write: nothing to tell
    assert.deepEqual(columnFromGithub(cur, { status: 'In progress', state: 'open' }, 'open'), { col: cur, tellAgent: null });
  }
});
