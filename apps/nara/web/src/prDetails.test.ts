// Basis: the panel a request's card opens lists the checks behind the card's counts, so the two
//   must sort every state the same way and count a re-run job once (the rule the computer applies
//   in `summarizeChecks`); and a link is built from the request's identity or stays inside its
//   repository, never wherever the computer's answer points (the card's own rule).
// Coverage gap: new module; nothing covered how GitHub's rows become the panel's rows.
// Minimal failing input: a CANCELLED run listed as running; a superseded run listed beside its
//   re-run; a failed run hidden because another workflow of the same name ran later; a check
//   whose `detailsUrl` is another site becoming a link; a later plain comment wiping out an
//   approval; the first hundred rows of more, or rows the computer could only partly read, shown
//   as the whole list.
// Tier: unit (pure functions)
import { describe, expect, it } from 'vitest';
import {
  currentPrChecks,
  normalizePrChecks,
  normalizePrDetail,
  normalizePrReviewers,
  prRepoUrl,
  readPrDetailRows,
} from './prDetails';

const ref = { owner: 'Acme', repo: 'app', prNumber: 7 };

const run = (
  name: string,
  status: string,
  conclusion: string | null,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  __typename: 'CheckRun',
  id: `run-${name}-${String(extra.databaseId ?? '')}`,
  databaseId: 1,
  name,
  status,
  conclusion,
  startedAt: '2026-12-04T10:00:00Z',
  completedAt: status === 'COMPLETED' ? '2026-12-04T10:01:16Z' : null,
  detailsUrl: 'https://github.com/acme/app/actions/runs/1/job/2',
  checkSuite: { id: 'suite-1', workflowRun: { workflow: { name: 'CI' } } },
  ...extra,
});

describe('normalizePrChecks', () => {
  it.each([
    ['COMPLETED', 'SUCCESS', 'passed'],
    ['COMPLETED', 'NEUTRAL', 'skipped'],
    ['COMPLETED', 'SKIPPED', 'skipped'],
    ['COMPLETED', 'FAILURE', 'failed'],
    ['COMPLETED', 'CANCELLED', 'failed'],
    ['COMPLETED', 'TIMED_OUT', 'failed'],
    ['COMPLETED', 'ACTION_REQUIRED', 'failed'],
    ['COMPLETED', 'STARTUP_FAILURE', 'failed'],
    ['COMPLETED', 'STALE', 'failed'],
    ['IN_PROGRESS', null, 'running'],
    ['QUEUED', null, 'queued'],
    ['WAITING', null, 'queued'],
    ['PENDING', null, 'queued'],
  ])('sorts a %s / %s run as %s, as the card counts it', (status, conclusion, state) => {
    expect(normalizePrChecks(ref, [run('check', status, conclusion)])[0]!.state).toBe(state);
  });

  it('names a job by its workflow, times it, and puts what needs attention first', () => {
    const checks = normalizePrChecks(ref, [
      run('unit', 'COMPLETED', 'SUCCESS'),
      run('lint', 'IN_PROGRESS', null),
      run('build', 'COMPLETED', 'FAILURE'),
      run('CI', 'QUEUED', null, { startedAt: null }),
      { __typename: 'StatusContext', id: 's1', context: 'ci/legacy', state: 'PENDING', createdAt: '2026-12-04T10:00:00Z' },
      { __typename: 'StatusContext', id: 's2', context: 'ci/deploy', state: 'ERROR' },
    ]);
    expect(checks.map((check) => [check.state, check.name])).toEqual([
      ['failed', 'CI / build'],
      ['failed', 'ci/deploy'],
      ['running', 'CI / lint'],
      // A job named like its workflow is not said twice.
      ['queued', 'CI'],
      ['queued', 'ci/legacy'],
      ['passed', 'CI / unit'],
    ]);
    const unit = checks.at(-1)!;
    expect(unit.completedAt! - unit.startedAt!).toBe(76_000);
    expect(checks.find((check) => check.name === 'CI')!.startedAt).toBeUndefined();
  });

  it('leaves out an earlier run of a job run again, keeps every job of a matrix, and hides nothing the card counts', () => {
    const suite = (id: string, workflow: string | null) => ({
      id,
      workflowRun: workflow ? { workflow: { name: workflow } } : null,
    });
    const checks = normalizePrChecks(ref, [
      run('unit', 'COMPLETED', 'CANCELLED', { databaseId: 10, checkSuite: suite('old', 'CI') }),
      run('unit', 'IN_PROGRESS', null, { databaseId: 20, checkSuite: suite('new', 'CI') }),
      run('shard', 'COMPLETED', 'SUCCESS', { databaseId: 30 }),
      run('shard', 'COMPLETED', 'FAILURE', { databaseId: 31 }),
      // Two services each reporting a check called `scan`: no workflow, so neither replaces the other.
      run('scan', 'COMPLETED', 'FAILURE', { databaseId: 40, checkSuite: suite('app-a', null) }),
      run('scan', 'COMPLETED', 'SUCCESS', { databaseId: 41, checkSuite: suite('app-b', null) }),
    ]);
    const shown = (total: number | null) => currentPrChecks(checks, total).map((check) => [check.state, check.name]);
    // The card counts five: the cancelled run was replaced.
    expect(shown(5)).toEqual([
      ['failed', 'CI / shard'],
      ['failed', 'scan'],
      ['running', 'CI / unit'],
      ['passed', 'CI / shard'],
      ['passed', 'scan'],
    ]);
    // The card counts six, so the two `CI / unit` runs are two workflows that share a name: the
    // cancelled one is a check of its own and is listed. The same when the count is unknown.
    expect(shown(6)).toContainEqual(['failed', 'CI / unit']);
    expect(shown(6)).toHaveLength(6);
    expect(shown(null)).toHaveLength(6);
  });

  it('links a check only to a page inside the request’s own repository', () => {
    const link = (detailsUrl: unknown) => normalizePrChecks(ref, [run('unit', 'COMPLETED', 'SUCCESS', { detailsUrl })])[0]!.url;
    expect(link('https://github.com/acme/app/actions/runs/1/job/2')).toBe('https://github.com/acme/app/actions/runs/1/job/2');
    // A review service's own page, another repository, a look-alike host, another scheme.
    expect(link('https://app.greptile.com/review/1')).toBeUndefined();
    expect(link('https://github.com/acme/other/actions/runs/1')).toBeUndefined();
    expect(link('https://github.com.evil.example/acme/app/actions')).toBeUndefined();
    expect(link('https://user@github.com/acme/app/actions')).toBeUndefined();
    expect(link('javascript:alert(1)')).toBeUndefined();
    expect(link('https://github.com/acme/app')).toBeUndefined();
    expect(prRepoUrl({ ...ref, provider: 'gitlab', host: 'github.com' }, 'https://github.com/acme/app/pull/7')).toBeUndefined();
  });
});

describe('normalizePrReviewers', () => {
  const review = (login: string, state: string, submittedAt: string) => ({ state, submittedAt, author: { login } });

  it('gives each reviewer their latest verdict; a comment keeps it and a dismissal takes it back', () => {
    expect(
      normalizePrReviewers([
        review('mia', 'APPROVED', '2026-12-04T10:00:00Z'),
        // A reply in a thread is a review that says nothing about the request as a whole.
        review('mia', 'COMMENTED', '2026-12-04T11:00:00Z'),
        review('kenji', 'APPROVED', '2026-12-04T09:00:00Z'),
        review('kenji', 'CHANGES_REQUESTED', '2026-12-04T12:00:00Z'),
        review('lou', 'CHANGES_REQUESTED', '2026-12-04T08:00:00Z'),
        review('lou', 'DISMISSED', '2026-12-04T13:00:00Z'),
        review('review-bot', 'COMMENTED', '2026-12-04T10:30:00Z'),
        { state: 'APPROVED', submittedAt: '2026-12-04T10:00:00Z', author: null },
      ]),
    ).toEqual([
      { login: 'kenji', verdict: 'changesRequested' },
      { login: 'mia', verdict: 'approved' },
    ]);
  });
});

describe('readPrDetailRows', () => {
  const pages = (answers: unknown[]) => {
    const asked: Array<string | undefined> = [];
    const read = readPrDetailRows(async (after) => {
      asked.push(after);
      return answers[asked.length - 1];
    });
    return { asked, read };
  };

  it('follows the computer’s cursor to the last page', async () => {
    const { asked, read } = pages([
      { ok: true, items: [1, 2], has_more: true, next_cursor: 'c1' },
      { ok: true, items: [3], has_more: false, next_cursor: 'c2' },
    ]);
    expect(await read).toEqual([1, 2, 3]);
    expect(asked).toEqual([undefined, 'c1']);
  });

  it.each([
    ['refused', [{ ok: false, errorCode: 'no-token' }]],
    ['only partly read', [{ ok: true, items: [], partial: true, errors: ['boom'] }]],
    ['lost between pages', [{ ok: true, items: [1], has_more: true, next_cursor: 'c1' }, { ok: false, errorCode: 'RESYNC_REQUIRED' }]],
    ['longer than three pages', Array.from({ length: 4 }, (_, n) => ({ ok: true, items: [n], has_more: true, next_cursor: `c${n}` }))],
  ])('gives nothing rather than part of a list that was %s', async (_name, answers) => {
    const { asked, read } = pages(answers);
    expect(await read).toBeNull();
    expect(asked.length).toBeLessThanOrEqual(3);
  });
});

describe('normalizePrDetail', () => {
  it('keeps rows that could not be read as unknown, not as empty', () => {
    expect(normalizePrDetail(ref, 'checks', [])).toEqual({ checks: [] });
    expect(normalizePrDetail(ref, 'checks', null)).toEqual({ checks: null });
    expect(normalizePrDetail(ref, 'reviews', null)).toEqual({ reviewers: null });
  });
});
