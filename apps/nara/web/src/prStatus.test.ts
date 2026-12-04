// Basis: the request panel must show the same requests desktop's title bar does, say the one thing
//   that matters about each, and ask the computer again only when the transcript gives a reason.
// Coverage gap: new module; no test covered which linked requests are shown, which fact wins the
//   headline, or what counts as a cue to read again.
// Minimal failing input: a request with one failed check and nine running must read as failed, not
//   as running; a removed link must not be shown.
// Tier: unit (pure functions)
import { describe, expect, it } from 'vitest';
import type { PrStatusResult, SessionPrRef } from '@cindy/maker-shared';
import {
  derivePrSignal,
  isLivePrEntry,
  mergePrEntries,
  resolvePrHeadline,
  selectSessionPrRefs,
  type ThreadPrEntry,
} from './prStatus';
import { buildTranscriptItems } from './transcriptModel';
import type { RawMessage } from './types';

const ref = (prNumber: number, extra?: Partial<SessionPrRef>): SessionPrRef =>
  ({
    id: `ref-${prNumber}`,
    sessionId: 's1',
    owner: 'acme',
    repo: 'app',
    prNumber,
    url: `https://github.com/acme/app/pull/${prNumber}`,
    firstSeenAt: 1,
    lastSeenAt: prNumber,
    ...extra,
  }) as SessionPrRef;

const ok = (prNumber: number, patch?: Partial<Extract<PrStatusResult, { ok: true }>>): PrStatusResult => ({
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

describe('selectSessionPrRefs', () => {
  it('orders like the title bar, drops removed and malformed links, and shows at most three', () => {
    const selected = selectSessionPrRefs([
      ref(1),
      ref(2, { removedAt: 5 }),
      ref(3, { pinned: true }),
      ref(4),
      ref(5),
      ref(6, { priority: 2 }),
      { owner: 'acme', repo: 'app', prNumber: 0 },
      { owner: 'acme', prNumber: 9 },
      null,
      ref(5),
    ]);
    expect(selected.map((item) => item.prNumber)).toEqual([3, 6, 5]);
    expect(selectSessionPrRefs({ not: 'a list' })).toEqual([]);
  });
});

describe('mergePrEntries', () => {
  it('keeps the last known status when a read comes back without one', () => {
    const merged = { ref: ref(1), status: ok(1, { status: 'merged' }) };
    const failed: PrStatusResult = { ok: false, owner: 'acme', repo: 'app', prNumber: 1, reason: 'fetch-failed' };
    expect(mergePrEntries([merged], [{ ref: ref(1), status: null }])[0]!.status).toEqual(merged.status);
    expect(mergePrEntries([merged], [{ ref: ref(1), status: failed }])[0]!.status).toEqual(merged.status);
    // The computer answered that the request is gone: "ready to merge" must not linger.
    const gone: PrStatusResult = { ok: false, owner: 'acme', repo: 'app', prNumber: 1, reason: 'not-found' };
    expect(mergePrEntries([merged], [{ ref: ref(1), status: gone }])[0]!.status).toEqual(gone);
    // A request seen for the first time has nothing to fall back on.
    expect(mergePrEntries([merged], [{ ref: ref(2), status: null }])[0]!.status).toBeNull();
    // A fresh answer always wins.
    const closed = ok(1, { status: 'closed' });
    expect(mergePrEntries([merged], [{ ref: ref(1), status: closed }])[0]!.status).toEqual(closed);
  });
});

describe('isLivePrEntry', () => {
  it('stops reading a request once it is merged or closed', () => {
    const live = (status: ThreadPrEntry['status']) => isLivePrEntry({ ref: ref(1), status });
    expect(live(null)).toBe(true);
    expect(live(ok(1))).toBe(true);
    expect(live(ok(1, { status: 'draft' }))).toBe(true);
    expect(live(ok(1, { status: 'merged' }))).toBe(false);
    expect(live(ok(1, { status: 'closed' }))).toBe(false);
    const failure = (reason: 'fetch-failed' | 'not-found' | 'no-token'): PrStatusResult => ({
      ok: false,
      owner: 'acme',
      repo: 'app',
      prNumber: 1,
      reason,
    });
    // A passing failure is tried again; one that needs something outside to change is not.
    expect(live(failure('fetch-failed'))).toBe(true);
    expect(live(failure('not-found'))).toBe(false);
    // A computer that is not signed in answers `no-token`; asking every 90 seconds changes nothing.
    expect(live(failure('no-token'))).toBe(false);
  });
});

describe('resolvePrHeadline', () => {
  const checks = (failed: number, pending: number, passed: number) => ({
    total: failed + pending + passed,
    failed,
    pending,
    passed,
    skipped: 0,
  });
  it.each<[string, PrStatusResult | null, { key: string; tone: string; count?: number }]>([
    ['nothing read yet', null, { key: 'unavailable', tone: 'neutral' }],
    [
      'read failed',
      { ok: false, owner: 'acme', repo: 'app', prNumber: 1, reason: 'no-token' },
      { key: 'unavailable', tone: 'neutral' },
    ],
    ['merged, whatever its checks say', ok(1, { status: 'merged', checks: checks(2, 0, 3) }), { key: 'merged', tone: 'done' }],
    ['closed', ok(1, { status: 'closed' }), { key: 'closed', tone: 'neutral' }],
    [
      'a failure outranks checks still running',
      ok(1, { checks: checks(1, 9, 4) }),
      { key: 'checksFailed', tone: 'bad', count: 1 },
    ],
    ['conflicts outrank running checks', ok(1, { mergeState: 'DIRTY', checks: checks(0, 3, 1) }), { key: 'conflict', tone: 'bad' }],
    [
      'requested changes outrank running checks',
      ok(1, { reviewDecision: 'CHANGES_REQUESTED', checks: checks(0, 3, 1) }),
      { key: 'changesRequested', tone: 'wait' },
    ],
    ['checks running', ok(1, { checks: checks(0, 3, 1) }), { key: 'checksRunning', tone: 'wait', count: 3 }],
    ['open review comments', ok(1, { unresolvedCount: 2, checks: checks(0, 0, 4) }), { key: 'threadsOpen', tone: 'wait', count: 2 }],
    ['a draft with nothing pending', ok(1, { status: 'draft', checks: checks(0, 0, 4) }), { key: 'draft', tone: 'neutral' }],
    ['ready', ok(1, { mergeState: 'CLEAN', checks: checks(0, 0, 4) }), { key: 'ready', tone: 'good' }],
    ['behind its base', ok(1, { mergeState: 'BEHIND' }), { key: 'behind', tone: 'wait' }],
    ['waiting for approval', ok(1, { mergeState: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' }), { key: 'reviewRequired', tone: 'wait' }],
    // An older computer sends no merge fields: green checks are all that is known.
    ['checks passed, merge state unknown', ok(1, { checks: checks(0, 0, 4) }), { key: 'checksPassed', tone: 'good' }],
    // Unknown checks are not passing checks.
    ['nothing known beyond open', ok(1, { checks: null, unresolvedCount: null }), { key: 'open', tone: 'neutral' }],
  ])('%s', (_name, status, expected) => {
    expect(resolvePrHeadline(status)).toEqual(expected);
  });
});

describe('derivePrSignal', () => {
  const base: RawMessage[] = [
    { id: 'u1', role: 'user', content: 'ship it', createdAt: 1 },
    { id: 'a1', role: 'assistant', content: 'Working on it.', createdAt: 2 },
  ];
  const signal = (messages: RawMessage[]) => derivePrSignal(buildTranscriptItems(messages));
  const bash = (id: string, command: string, done = true): RawMessage[] => [
    { id: `${id}-use`, toolUseId: id, role: 'tool_use', content: { toolName: 'Bash', input: { command } }, createdAt: 3 },
    ...(done ? [{ id: `${id}-result`, toolUseId: id, role: 'tool_result', content: 'ok', createdAt: 4 }] : []),
  ];

  it('changes when a message links a request, and not for other links or ordinary steps', () => {
    const quiet = signal(base);
    expect(signal([...base, { id: 'a2', role: 'assistant', content: 'See https://github.com/acme/app/issues/7.' }])).toBe(quiet);
    expect(signal([...base, ...bash('t1', 'pnpm test')])).toBe(quiet);
    const linked = signal([
      ...base,
      { id: 'a2', role: 'assistant', content: 'Opened https://github.com/acme/app/pull/12.' },
    ]);
    expect(linked).not.toBe(quiet);
    // The same link again is not news.
    expect(
      signal([
        ...base,
        { id: 'a2', role: 'assistant', content: 'Opened https://github.com/acme/app/pull/12.' },
        { id: 'a3', role: 'assistant', content: 'Again: https://github.com/acme/app/pull/12/files' },
      ]),
    ).toBe(linked);
  });

  it('changes when a step that opens or manages a request has finished, not while it runs', () => {
    const quiet = signal(base);
    expect(signal([...base, ...bash('t1', 'gh pr create --fill', false)])).toBe(quiet);
    expect(signal([...base, ...bash('t1', 'gh pr create --fill')])).not.toBe(quiet);
    expect(signal([...base, ...bash('t1', 'glab mr create')])).not.toBe(quiet);
  });
});
