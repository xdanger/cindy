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
  PR_REFS_LIST_ALL_LIMIT,
  applyPrStatusToEntries,
  derivePrSignal,
  groupSessionPrRefsBySession,
  isLivePrEntry,
  isPrReadUnsupportedError,
  isStalePrStatusByObservedAt,
  mergePrEntries,
  mergedPrKeys,
  prActivityAt,
  prCardTitle,
  prCommentCount,
  refusedPrReadChannel,
  resolvePrAttentionTone,
  resolvePrHeadline,
  selectSessionPrRefs,
  sortPrEntries,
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
  it('keeps the most recently mentioned requests, newest first, and drops removed and malformed links', () => {
    const selected = selectSessionPrRefs([
      ref(1),
      ref(2, { removedAt: 5 }),
      // Pinning orders desktop's title bar; here only recency does.
      ref(3, { pinned: true }),
      ref(4),
      ref(5),
      { owner: 'acme', repo: 'app', prNumber: 0 },
      { owner: 'acme', prNumber: 9 },
      null,
      ref(5),
    ]);
    expect(selected.map((item) => item.prNumber)).toEqual([5, 4, 3, 1]);
    expect(selectSessionPrRefs({ not: 'a list' })).toEqual([]);
    const many = selectSessionPrRefs(Array.from({ length: 30 }, (_, i) => ref(i + 1)));
    expect(many).toHaveLength(30);
    expect(many[0]!.prNumber).toBe(30);
    expect(many[29]!.prNumber).toBe(1);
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

  it('stamps a request when its status changes, and only then', () => {
    const running = ok(1, { checks: { total: 3, failed: 0, passed: 1, pending: 2, skipped: 0 } });
    const first = mergePrEntries([], [{ ref: ref(1), status: running }], 1_000);
    // The first status seen is not a change: opening a task must not reshuffle its cards.
    expect(first[0]!.changedAt).toBeUndefined();
    // Nor is the first status after reads that failed: nothing was seen to change.
    const failedFirst: PrStatusResult = { ok: false, owner: 'acme', repo: 'app', prNumber: 1, reason: 'no-token' };
    const recovered = mergePrEntries([{ ref: ref(1), status: failedFirst }], [{ ref: ref(1), status: running }], 1_500);
    expect(recovered[0]!.changedAt).toBeUndefined();
    // The same status again, or a read that came back empty, changes nothing.
    expect(mergePrEntries(first, [{ ref: ref(1), status: { ...running, observedAt: 9 } }], 2_000)[0]!.changedAt).toBeUndefined();
    expect(mergePrEntries(first, [{ ref: ref(1), status: null }], 2_000)[0]!.changedAt).toBeUndefined();
    const passed = ok(1, { checks: { total: 3, failed: 0, passed: 3, pending: 0, skipped: 0 } });
    const second = mergePrEntries(first, [{ ref: ref(1), status: passed }], 3_000);
    expect(second[0]!.changedAt).toBe(3_000);
    // The stamp is kept until the next change.
    expect(mergePrEntries(second, [{ ref: ref(1), status: passed }], 4_000)[0]!.changedAt).toBe(3_000);
  });

  it('does not move a request to the front for a new comment, or for a computer that starts counting', () => {
    const first = mergePrEntries([], [{ ref: ref(1), status: ok(1) }], 1_000);
    const counted = mergePrEntries(first, [{ ref: ref(1), status: ok(1, { commentCount: 4 }) }], 2_000);
    expect(counted[0]!.changedAt).toBeUndefined();
    expect(mergePrEntries(counted, [{ ref: ref(1), status: ok(1, { commentCount: 5 }) }], 3_000)[0]!.changedAt).toBeUndefined();
  });

  it('fences stale polls by push sequence and observedAt, including cold entries', () => {
    const pushedMerged = ok(1, { status: 'merged', observedAt: 1_800 });
    const lateOpen = ok(1, { status: 'open', observedAt: 2_500 });
    const fenced = mergePrEntries(
      [{ ref: ref(1), status: pushedMerged }],
      [{ ref: ref(1), status: lateOpen }],
      3_000,
      {
        isFenced: () => true,
        latestStatusFor: () => pushedMerged,
      },
    );
    expect(fenced[0]!.status).toEqual(pushedMerged);

    const coldFenced = mergePrEntries(
      [],
      [{ ref: ref(1), status: ok(1, { status: 'open', observedAt: 1_000 }) }],
      3_000,
      {
        latestStatusFor: () => ok(1, { status: 'merged', observedAt: 2_000 }),
      },
    );
    expect(coldFenced[0]!.status).toMatchObject({ status: 'merged', observedAt: 2_000 });

    const staleByObservedAt = mergePrEntries(
      [{ ref: ref(1), status: ok(1, { status: 'merged', observedAt: 2_000 }) }],
      [{ ref: ref(1), status: ok(1, { status: 'open', observedAt: 1_500 }) }],
      3_000,
    );
    expect(staleByObservedAt[0]!.status).toMatchObject({ status: 'merged', observedAt: 2_000 });
    expect(isStalePrStatusByObservedAt(ok(1, { observedAt: 2_000 }), ok(1, { observedAt: 1_500 }))).toBe(true);
    expect(isStalePrStatusByObservedAt(ok(1, { observedAt: 2_000 }), ok(1, { observedAt: 2_000 }))).toBe(false);
  });
});

describe('applyPrStatusToEntries', () => {
  it('updates matching entries, resorts settled PRs below live PRs, and isolates push vs non-push fencing', () => {
    const initial: ThreadPrEntry[] = [
      { ref: ref(2, { lastSeenAt: 20 }), status: ok(2, { status: 'open', observedAt: 2_000 }) },
      { ref: ref(1, { lastSeenAt: 10 }), status: ok(1, { status: 'open', observedAt: 1_000 }) },
    ];
    const staleCard = applyPrStatusToEntries(
      initial,
      ok(2, { status: 'merged', observedAt: 1_500 }),
      5_000,
      { fromPush: false },
    );
    expect(staleCard.changed).toBe(false);

    const pushed = applyPrStatusToEntries(
      initial,
      ok(2, { status: 'merged', observedAt: 1_800 }),
      5_000,
      { fromPush: true },
    );
    expect(pushed.changed).toBe(true);
    expect(pushed.entries.map((item) => item.ref.prNumber)).toEqual([1, 2]);
    expect(pushed.entries[1]!.status).toMatchObject({ status: 'merged', observedAt: 1_800 });
    expect(pushed.entries[1]!.changedAt).toBe(5_000);

    const partial: ThreadPrEntry[] = [{ ref: ref(3, { lastSeenAt: 30 }), status: null }];
    const filled = applyPrStatusToEntries(partial, ok(3, { status: 'open' }), 6_000, { fromPush: true });
    expect(filled.changed).toBe(true);
    expect(filled.entries[0]!.status).toMatchObject({ status: 'open' });
    expect(filled.entries[0]!.changedAt).toBeUndefined();

    const unsupported: ThreadPrEntry[] = [
      { ref: ref(4, { lastSeenAt: 40 }), status: { ok: false, owner: 'acme', repo: 'app', prNumber: 4, reason: 'unsupported' } },
    ];
    expect(applyPrStatusToEntries(unsupported, ok(4, { status: 'open' }), 7_000, { fromPush: false }).changed).toBe(false);
    expect(applyPrStatusToEntries(unsupported, ok(4, { status: 'open' }), 7_000, { fromPush: true }).changed).toBe(true);
  });
});

describe('prCommentCount', () => {
  const count = (patch: Partial<Extract<PrStatusResult, { ok: true }>>) =>
    prCommentCount(ok(1, patch) as Extract<PrStatusResult, { ok: true }>);

  it('is unknown when the computer is too old to count, or cannot', () => {
    expect(count({})).toBeNull();
    expect(count({ commentCount: null })).toBeNull();
  });

  it('gives the count, zero included', () => {
    expect(count({ commentCount: 0 })).toBe(0);
    expect(count({ commentCount: 12, unresolvedCount: 2 })).toBe(12);
    expect(count({ commentCount: 3, unresolvedCount: null })).toBe(3);
  });

  it('rejects a count that cannot be right', () => {
    expect(count({ commentCount: -1 })).toBeNull();
    expect(count({ commentCount: 1.5 })).toBeNull();
    expect(count({ commentCount: '4' as never })).toBeNull();
    expect(count({ commentCount: 1, unresolvedCount: 2 })).toBeNull();
  });
});

describe('sortPrEntries', () => {
  it('puts the most recently active request first, whether it was mentioned or seen to change', () => {
    const entries = [
      { ref: ref(1, { lastSeenAt: 100 }), status: ok(1) },
      { ref: ref(2, { lastSeenAt: 300 }), status: ok(2) },
      { ref: ref(3, { lastSeenAt: 200 }), status: ok(3) },
    ];
    expect(sortPrEntries(entries).map((item) => item.ref.prNumber)).toEqual([2, 3, 1]);
    // The oldest one's checks finish: it moves to the front.
    const bumped = [{ ...entries[0]!, changedAt: 500 }, entries[1]!, entries[2]!];
    expect(sortPrEntries(bumped).map((item) => item.ref.prNumber)).toEqual([1, 2, 3]);
    expect(prActivityAt(bumped[0]!)).toBe(500);
  });

  it('groups live requests above settled ones while preserving recency within each group', () => {
    const entries: ThreadPrEntry[] = [
      { ref: ref(10, { lastSeenAt: 900 }), status: ok(10, { status: 'merged' }) },
      { ref: ref(11, { lastSeenAt: 100 }), status: ok(11, { status: 'open' }) },
      { ref: ref(12, { lastSeenAt: 800 }), status: ok(12, { status: 'closed' }) },
      { ref: ref(13, { lastSeenAt: 50 }), status: ok(13, { status: 'draft' }) },
    ];
    expect(sortPrEntries(entries).map((item) => item.ref.prNumber)).toEqual([11, 13, 10, 12]);
  });
});

describe('resolvePrAttentionTone', () => {
  it('returns bad for failed checks or conflicts, running for active checks, wait for review alerts, and null for passive states', () => {
    expect(resolvePrAttentionTone([])).toBeNull();
    expect(
      resolvePrAttentionTone([
        { ref: ref(1), status: ok(1, { status: 'merged' }) },
        { ref: ref(2), status: ok(2, { reviewDecision: 'REVIEW_REQUIRED' }) },
        { ref: ref(3), status: ok(3, { mergeState: 'BEHIND' }) },
        { ref: ref(4), status: ok(4, { mergeState: 'CLEAN' }) },
      ]),
    ).toBeNull();
    expect(
      resolvePrAttentionTone([
        {
          ref: ref(1),
          status: ok(1, { checks: { total: 2, failed: 0, passed: 1, pending: 1, skipped: 0 } }),
        },
      ]),
    ).toBe('running');
    expect(
      resolvePrAttentionTone([
        {
          ref: ref(1),
          status: ok(1, {
            reviewDecision: 'CHANGES_REQUESTED',
            checks: { total: 2, failed: 0, passed: 1, pending: 1, skipped: 0 },
          }),
        },
      ]),
    ).toBe('running');
    expect(
      resolvePrAttentionTone([
        { ref: ref(1), status: ok(1, { unresolvedCount: 2 }) },
        {
          ref: ref(2),
          status: ok(2, { checks: { total: 2, failed: 0, passed: 1, pending: 1, skipped: 0 } }),
        },
      ]),
    ).toBe('running');
    expect(
      resolvePrAttentionTone([{ ref: ref(1), status: ok(1, { unresolvedCount: 2 }) }]),
    ).toBe('wait');
    expect(
      resolvePrAttentionTone([
        { ref: ref(1), status: ok(1, { reviewDecision: 'CHANGES_REQUESTED' }) },
      ]),
    ).toBe('wait');
    expect(
      resolvePrAttentionTone([
        {
          ref: ref(1),
          status: ok(1, { checks: { total: 2, failed: 0, passed: 1, pending: 1, skipped: 0 } }),
        },
        {
          ref: ref(2),
          status: ok(2, { checks: { total: 2, failed: 1, passed: 1, pending: 0, skipped: 0 } }),
        },
      ]),
    ).toBe('bad');
    expect(resolvePrAttentionTone([{ ref: ref(1), status: ok(1, { conflicts: true }) }])).toBe(
      'bad',
    );
  });
});

describe('mergedPrKeys', () => {
  it('names only merged requests as settled; a closed one can be reopened', () => {
    expect(
      mergedPrKeys([
        { ref: ref(1), status: ok(1, { status: 'merged' }) },
        { ref: ref(2), status: ok(2, { status: 'closed' }) },
        { ref: ref(3), status: ok(3) },
        { ref: ref(4), status: null },
      ]),
    ).toEqual(['github:github.com/acme/app#1']);
  });
});

describe('prCardTitle', () => {
  it.each([
    ['feat(nara): show provider quotas', 'show provider quotas'],
    ['fix!: stop the timer', 'stop the timer'],
    ['Add the thing', 'Add the thing'],
    // Not a commit-type label: the colon is part of the sentence.
    ['Note: this is fine', 'Note: this is fine'],
    ['feat(nara):', 'feat(nara):'],
    ['Re-land "feat: x"', 'Re-land "feat: x"'],
  ])('%s', (title, shown) => {
    expect(prCardTitle(title)).toBe(shown);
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

  it.each([
    ['answer', 'Which PR?', 'https://github.com/acme/app/pull/12'],
    ['question', 'Merge https://github.com/acme/app/pull/12?', 'Yes'],
  ])('changes when an answered question carries a request link in its %s', (_part, question, answer) => {
    const quiet = signal(base);
    expect(
      signal([
        ...base,
        {
          id: 'ask',
          role: 'ask_user',
          content: {
            requestId: 'async-question:q:0',
            questions: [{ id: 'q1', question }],
            status: 'answered',
            answers: { q1: answer },
          },
          createdAt: 3,
        },
        {
          id: 'reply',
          clientId: 'question-reply:answered:async-question:q:0:d',
          role: 'user',
          content: `${question}\n${answer}`,
          createdAt: 4,
        },
      ]),
    ).not.toBe(quiet);
  });
});

describe('refusedPrReadChannel', () => {
  it.each([
    [
      'git-context:pr-refs:list',
      { code: 'CHANNEL_NOT_ALLOWED', message: "channel 'git-context:pr-refs:list' not allowed remotely" },
    ],
    [
      'git-context:pr-refs:list-all',
      { code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED', message: "channel 'git-context:pr-refs:list-all' not allowed remotely" },
    ],
    [
      'git-context:pr-status',
      Object.assign(
        new Error("[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'git-context:pr-status' not allowed remotely"),
        { code: 'CHANNEL_NOT_ALLOWED' },
      ),
    ],
    [
      'git-context:mr-status',
      Object.assign(
        new Error("[CHANNEL_NOT_ALLOWED] channel 'git-context:mr-status' not allowed remotely"),
        { code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' },
      ),
    ],
    [
      'git-context:github-read',
      new Error("Error invoking remote method 'invoke': Error: [CHANNEL_NOT_ALLOWED] channel 'git-context:github-read' not allowed remotely"),
    ],
    [
      'git-context:pr-refs:list',
      "[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'git-context:pr-refs:list' not allowed remotely",
    ],
  ] as const)('matches definitive refusal for %s', (channel, error) => {
    expect(refusedPrReadChannel(error)).toBe(channel);
    expect(isPrReadUnsupportedError(error, channel)).toBe(true);
    expect(isPrReadUnsupportedError(error, channel === 'git-context:mr-status' ? 'git-context:pr-status' : 'git-context:mr-status')).toBe(false);
  });

  it.each([
    new Error('GITHUB_READ_UNSUPPORTED: update the target computer to use GitHub queries'),
    new Error('[IPC_ERROR] GITHUB_READ_UNSUPPORTED: update the target computer to use GitHub queries'),
    { code: 'IPC_ERROR', message: "[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'git-context:pr-refs:list' not allowed remotely" },
    { code: 'CHANNEL_NOT_ALLOWED' },
    { code: 'CHANNEL_NOT_ALLOWED', message: 'Transport disabled by current host policy' },
    { code: 'CHANNEL_NOT_ALLOWED', message: 'Encrypted transport required' },
    { code: 'CHANNEL_NOT_ALLOWED', message: "channel 'git-context:pr-refs:list' not allowed" },
    { code: 'CHANNEL_NOT_ALLOWED', message: "channel 'local-db:sessions:list' not allowed remotely" },
    new Error("[NOT_FOUND] no local IPC handler for channel 'git-context:pr-refs:list'"),
    new Error('[INVOKE_TIMEOUT] timed out'),
    null,
  ])('rejects non-definitive error %o', (error) => {
    expect(refusedPrReadChannel(error)).toBeNull();
    expect(isPrReadUnsupportedError(error)).toBe(false);
  });
});

describe('groupSessionPrRefsBySession', () => {
  it('returns null for null or non-array payloads', () => {
    expect(groupSessionPrRefsBySession(null)).toBeNull();
    expect(groupSessionPrRefsBySession(undefined)).toBeNull();
    expect(groupSessionPrRefsBySession({})).toBeNull();
  });

  it('groups valid active refs per session and applies dedup and card limit', () => {
    const grouped = groupSessionPrRefsBySession([
      ref(1, { sessionId: 's1' }),
      ref(2, { sessionId: 's1', removedAt: 10 }),
      ref(1, { sessionId: 's1' }),
      ref(3, { sessionId: 's2' }),
      { sessionId: '', owner: 'acme', repo: 'app', prNumber: 4 },
      { owner: 'acme', repo: 'app', prNumber: 5 },
      null,
    ]);
    expect(grouped?.truncated).toBe(false);
    expect(grouped?.bySession.get('s1')?.map((item) => item.prNumber)).toEqual([1]);
    expect(grouped?.bySession.get('s2')?.map((item) => item.prNumber)).toEqual([3]);
    expect(grouped?.bySession.size).toBe(2);
  });

  it('marks snapshots at the remote row limit as incomplete', () => {
    const rows = Array.from({ length: PR_REFS_LIST_ALL_LIMIT }, (_, index) =>
      ref(index + 1, { sessionId: `s-${index}` }),
    );
    const grouped = groupSessionPrRefsBySession(rows);
    expect(grouped?.truncated).toBe(true);
  });

  it('marks snapshots near the remote byte limit as incomplete', () => {
    const padding = 'x'.repeat(1800);
    const rows = Array.from({ length: 600 }, (_, index) =>
      ref(index + 1, { sessionId: `s-${index}`, url: `https://github.com/acme/app/pull/${index + 1}?p=${padding}` }),
    );
    const grouped = groupSessionPrRefsBySession(rows);
    expect(grouped?.truncated).toBe(true);
  });
});
