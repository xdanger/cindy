import { describe, expect, it } from 'vitest';
import type { PrStatusResult, SessionPrRef } from '@cindy/maker-shared';
import {
  PR_STATUS_STALE_MS,
  mostUrgentPrEntry,
  prSecondaryMarks,
  resolvePrAttentionTone,
  resolvePrSignal,
  splitSettledPrEntries,
  stalePrObservedAt,
  summarizePrTones,
} from './prSignal';
import type { OkPrStatus, ThreadPrEntry } from './prStatus';

const ref = (prNumber: number): SessionPrRef =>
  ({
    id: `ref-${prNumber}`,
    sessionId: 's1',
    owner: 'acme',
    repo: 'app',
    prNumber,
    url: `https://github.com/acme/app/pull/${prNumber}`,
    firstSeenAt: 1,
    lastSeenAt: prNumber,
  }) as SessionPrRef;

const ok = (patch: Partial<OkPrStatus> = {}, prNumber = 1): OkPrStatus => ({
  ok: true,
  owner: 'acme',
  repo: 'app',
  prNumber,
  status: 'open',
  title: `PR ${prNumber}`,
  htmlUrl: `https://github.com/acme/app/pull/${prNumber}`,
  branch: 'feat/x',
  unresolvedCount: 0,
  ...patch,
});

const failure = (reason: Extract<PrStatusResult, { ok: false }>['reason']): PrStatusResult => ({
  ok: false,
  owner: 'acme',
  repo: 'app',
  prNumber: 1,
  reason,
});

const checks = (failed: number, pending: number, passed: number, skipped = 0) => ({
  total: failed + pending + passed + skipped,
  failed,
  pending,
  passed,
  skipped,
});

const entry = (prNumber: number, status: PrStatusResult | null): ThreadPrEntry => ({
  ref: ref(prNumber),
  status,
});

describe('resolvePrSignal', () => {
  const everythingWrong: Partial<OkPrStatus> = {
    mergeState: 'DIRTY',
    checks: checks(2, 3, 4),
    reviewDecision: 'CHANGES_REQUESTED',
    unresolvedCount: 5,
  };

  it.each<[string, PrStatusResult | null, string, string, number?]>([
    ['no answer yet', null, 'unread', 'neutral'],
    ['a read that failed', failure('fetch-failed'), 'unavailable', 'neutral'],
    ['deleted, or hidden from this account', failure('not-found'), 'gone', 'neutral'],
    ['no token', failure('no-token'), 'signIn', 'neutral'],
    ['gh signed out', failure('gh-not-logged-in'), 'signIn', 'neutral'],
    ['glab signed out', failure('glab-not-logged-in'), 'signIn', 'neutral'],
    ['organization sign-in missing', failure('gh-sso-required'), 'sso', 'neutral'],
    ['gh not installed', failure('gh-missing'), 'cliMissing', 'neutral'],
    ['glab not installed', failure('glab-missing'), 'cliMissing', 'neutral'],
    ['computer too old', failure('unsupported'), 'unsupported', 'neutral'],

    ['merged, whatever else it says', ok({ ...everythingWrong, status: 'merged' }), 'merged', 'done'],
    ['closed, whatever else it says', ok({ ...everythingWrong, status: 'closed' }), 'closed', 'neutral'],

    ['conflicts stop everybody', ok(everythingWrong), 'conflict', 'bad'],
    ['conflicts reported by GitLab', ok({ conflicts: true, checks: checks(1, 0, 1) }), 'conflict', 'bad'],
    ['a failure outranks review and running checks', ok({ ...everythingWrong, mergeState: 'BLOCKED' }), 'checksFailed', 'bad', 2],
    ['a draft still shows its failure', ok({ status: 'draft', mergeState: 'DRAFT', checks: checks(1, 0, 3) }), 'checksFailed', 'bad', 1],
    ['requested changes outrank running checks', ok({ reviewDecision: 'CHANGES_REQUESTED', checks: checks(0, 3, 1) }), 'changesRequested', 'act'],
    ['open threads outrank running checks', ok({ unresolvedCount: 2, checks: checks(0, 3, 1) }), 'threadsOpen', 'act', 2],
    ['a failure that does not stop the merge', ok({ mergeState: 'UNSTABLE', checks: checks(1, 2, 3) }), 'optionalFailed', 'act', 1],
    ['review outranks a failure that does not stop the merge', ok({ mergeState: 'UNSTABLE', unresolvedCount: 1, checks: checks(1, 0, 3) }), 'threadsOpen', 'act', 1],
    ['behind its base', ok({ mergeState: 'BEHIND', checks: checks(0, 2, 1) }), 'behind', 'act'],
    ['checks running', ok({ mergeState: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED', checks: checks(0, 3, 1) }), 'checksRunning', 'busy', 3],
    ['optional checks running', ok({ mergeState: 'UNSTABLE', checks: checks(0, 1, 1) }), 'checksRunning', 'busy', 1],
    ['a draft at rest', ok({ status: 'draft', mergeState: 'DRAFT', checks: checks(0, 0, 4) }), 'draft', 'neutral'],
    ['ready', ok({ mergeState: 'CLEAN', reviewDecision: 'APPROVED', checks: checks(0, 0, 4) }), 'ready', 'good'],
    ['ready, with hooks', ok({ mergeState: 'HAS_HOOKS' }), 'ready', 'good'],
    ['waiting for a reviewer', ok({ mergeState: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED', checks: checks(0, 0, 4) }), 'reviewRequired', 'wait'],
    ['stopped by a rule it cannot name', ok({ mergeState: 'BLOCKED', reviewDecision: 'APPROVED', checks: checks(0, 0, 4) }), 'blocked', 'wait'],
    ['approved, merge state still being worked out', ok({ mergeState: 'UNKNOWN', reviewDecision: 'APPROVED', checks: checks(0, 0, 4) }), 'approved', 'good'],
    ['green checks are all that is known', ok({ checks: checks(0, 0, 4) }), 'checksPassed', 'good'],
    ['only skipped checks prove nothing', ok({ checks: checks(0, 0, 0, 3) }), 'open', 'neutral'],
    ['nothing known beyond open', ok({ checks: null, unresolvedCount: null }), 'open', 'neutral'],
  ])('%s', (_name, status, key, tone, count) => {
    expect(resolvePrSignal(status)).toEqual(count === undefined ? { key, tone } : { key, tone, count });
  });
});

describe('mostUrgentPrEntry', () => {
  it('picks what is broken, then what waits for you, then what is ready, over what others hold up', () => {
    const merged = entry(1, ok({ status: 'merged' }));
    const waiting = entry(2, ok({ mergeState: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' }));
    const running = entry(3, ok({ checks: checks(0, 1, 0) }));
    const ready = entry(4, ok({ mergeState: 'CLEAN' }));
    const asked = entry(5, ok({ reviewDecision: 'CHANGES_REQUESTED' }));
    const failed = entry(6, ok({ checks: checks(1, 0, 0) }));
    const pool = [merged, waiting, running, ready, asked, failed];
    const order: number[] = [];
    while (pool.length > 0) {
      const next = mostUrgentPrEntry(pool)!;
      order.push(next.ref.prNumber);
      pool.splice(pool.indexOf(next), 1);
    }
    expect(order).toEqual([6, 5, 4, 3, 2, 1]);
    expect(mostUrgentPrEntry([])).toBeNull();
  });

  it('keeps the first of two equally urgent requests', () => {
    const first = entry(8, ok({ checks: checks(1, 0, 0) }));
    const second = entry(9, ok({ checks: checks(4, 0, 0) }));
    expect(mostUrgentPrEntry([first, second])).toBe(first);
  });
});

describe('prSecondaryMarks', () => {
  const marks = (patch: Partial<OkPrStatus>) => {
    const status = ok(patch);
    return prSecondaryMarks(status, resolvePrSignal(status)).map((mark) => [mark.key, mark.count]);
  };

  it('adds what the signal leaves out and never repeats it', () => {
    expect(marks({ mergeState: 'DIRTY', checks: checks(2, 0, 1), reviewDecision: 'CHANGES_REQUESTED', unresolvedCount: 3 })).toEqual([
      ['failed', 2],
      ['changesRequested', undefined],
      ['threads', 3],
    ]);
    expect(marks({ unresolvedCount: 3 })).toEqual([]);
    expect(marks({ reviewDecision: 'CHANGES_REQUESTED', unresolvedCount: 1 })).toEqual([['threads', 1]]);
    expect(marks({ reviewDecision: 'APPROVED', mergeState: 'CLEAN' })).toEqual([['approved', undefined]]);
    expect(marks({ reviewDecision: 'APPROVED' })).toEqual([]);
  });

  it('says nothing about a settled request', () => {
    expect(marks({ status: 'merged', unresolvedCount: 4, reviewDecision: 'APPROVED' })).toEqual([]);
  });
});

describe('resolvePrAttentionTone', () => {
  const tone = (...statuses: PrStatusResult[]) =>
    resolvePrAttentionTone(statuses.map((status, index) => entry(index + 1, status)));
  const running = ok({ checks: checks(0, 1, 1) });

  it('stays quiet while nothing waits for anybody here', () => {
    expect(tone()).toBeNull();
    expect(
      tone(
        ok({ status: 'merged' }),
        ok({ reviewDecision: 'REVIEW_REQUIRED' }),
        ok({ mergeState: 'BEHIND' }),
        ok({ mergeState: 'CLEAN' }),
      ),
    ).toBeNull();
  });

  it('lets a broken request win, then one that waits for you, then running checks', () => {
    expect(tone(running)).toBe('running');
    expect(tone(ok({ unresolvedCount: 2 }))).toBe('wait');
    expect(tone(ok({ reviewDecision: 'CHANGES_REQUESTED', checks: checks(0, 1, 1) }))).toBe('wait');
    expect(tone(running, ok({ unresolvedCount: 2 }))).toBe('wait');
    expect(tone(running, ok({ unresolvedCount: 2 }), ok({ checks: checks(1, 0, 1) }))).toBe('bad');
    expect(tone(ok({ conflicts: true }))).toBe('bad');
  });
});

describe('summarizePrTones', () => {
  it('counts requests per tone, worst first, and leaves out the quiet ones', () => {
    expect(
      summarizePrTones([
        entry(1, ok({ status: 'merged' })),
        entry(2, ok({ mergeState: 'CLEAN' })),
        entry(3, ok({ checks: checks(1, 0, 0) })),
        entry(4, ok({ conflicts: true })),
        entry(5, null),
      ]).map(({ tone, count }) => [tone, count]),
    ).toEqual([
      ['bad', 2],
      ['good', 1],
    ]);
  });
});

describe('stalePrObservedAt', () => {
  it('flags only an old reading of a request that can still change', () => {
    const now = 100 * 60_000;
    const old = now - PR_STATUS_STALE_MS;
    expect(stalePrObservedAt(entry(1, ok({ observedAt: old })), now)).toBe(old);
    expect(stalePrObservedAt(entry(1, ok({ observedAt: old + 1 })), now)).toBeNull();
    expect(stalePrObservedAt(entry(1, ok({ status: 'merged', observedAt: old })), now)).toBeNull();
    expect(stalePrObservedAt(entry(1, ok()), now)).toBeNull();
    expect(stalePrObservedAt(entry(1, null), now)).toBeNull();
  });
});

describe('splitSettledPrEntries', () => {
  const settled = (prNumber: number) => entry(prNumber, ok({ status: 'merged' }, prNumber));
  const live = (prNumber: number) => entry(prNumber, ok({}, prNumber));

  it('keeps every live request and the latest two settled ones', () => {
    const { shown, folded } = splitSettledPrEntries([live(9), entry(8, null), settled(7), settled(6), settled(5), settled(4)]);
    expect(shown.map((item) => item.ref.prNumber)).toEqual([9, 8, 7, 6]);
    expect(folded.map((item) => item.ref.prNumber)).toEqual([5, 4]);
  });

  it('does not fold a single request away', () => {
    expect(splitSettledPrEntries([settled(3), settled(2), settled(1)]).folded).toEqual([]);
  });
});
