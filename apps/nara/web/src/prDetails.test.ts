// Basis: the panel a request's card opens lists the checks behind the card's counts, so the two
//   must sort every state the same way and count a re-run job once (the rule the computer applies
//   in `summarizeChecks`); and a link is built from the request's identity or stays inside its
//   repository, never wherever the computer's answer points (the card's own rule).
// Coverage gap: new module; nothing covered how GitHub's rows become the panel's rows.
// Minimal failing input: a CANCELLED run listed as running; a superseded run listed beside its
//   re-run; a check whose `detailsUrl` is another site becoming a link; a later plain comment
//   wiping out an approval.
// Tier: unit (pure functions)
import { describe, expect, it } from 'vitest';
import { normalizePrChecks, normalizePrDetail, normalizePrReviewers, prRepoUrl } from './prDetails';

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

  it('keeps only the newest run of a job that was run again, and every job of a matrix', () => {
    const checks = normalizePrChecks(ref, [
      run('unit', 'COMPLETED', 'CANCELLED', { databaseId: 10, checkSuite: { id: 'old', workflowRun: { workflow: { name: 'CI' } } } }),
      run('unit', 'IN_PROGRESS', null, { databaseId: 20, checkSuite: { id: 'new', workflowRun: { workflow: { name: 'CI' } } } }),
      run('shard', 'COMPLETED', 'SUCCESS', { databaseId: 30 }),
      run('shard', 'COMPLETED', 'FAILURE', { databaseId: 31 }),
    ]);
    expect(checks.map((check) => [check.state, check.name])).toEqual([
      ['failed', 'CI / shard'],
      ['running', 'CI / unit'],
      ['passed', 'CI / shard'],
    ]);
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

describe('normalizePrDetail', () => {
  it('reads an answer the computer could not give as unknown, not as empty', () => {
    expect(normalizePrDetail(ref, 'checks', { ok: true, items: [] })).toEqual({ checks: [] });
    expect(normalizePrDetail(ref, 'checks', { ok: false, errorCode: 'no-token' })).toEqual({ checks: null });
    expect(normalizePrDetail(ref, 'reviews', null)).toEqual({ reviewers: null });
  });
});
