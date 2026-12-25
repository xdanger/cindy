import { describe, expect, it } from 'vitest';
import type { BuddyProfile, UnifiedThread } from '../types';
import {
  BUILTIN_CINDY_BUDDY_ID,
  findBuddyReadMark,
  listAttentionThreadsForBuddy,
  listThreadsForBuddy,
  mergeBuddiesAcrossRunners,
  parseRemoteBots,
  parseTeammatesCollection,
  pickBuddyForCanonicalSession,
  pickDefaultBuddy,
  pickPrimaryThreadForBuddy,
  reconcileBuddyAttentionAfterTerminalThreadPatch,
  removeBuddyMemberFromList,
} from './buddies';
import { BrowserThreadAggregator } from './threads';

function makeBuddy(overrides: Partial<BuddyProfile> & { id: string; botId: string; name: string }): BuddyProfile {
  return {
    executorId: 'dev-1',
    executorName: 'Studio',
    executorOnline: true,
    description: null,
    avatar: null,
    avatarColor: null,
    status: 'active',
    canonicalSessionId: null,
    canonicalThreadId: null,
    sessionIds: [],
    lastActivityAt: 0,
    running: false,
    needsYou: false,
    ...overrides,
  };
}

function makeThread(overrides: Partial<UnifiedThread> & { id: string; sessionId: string }): UnifiedThread {
  return {
    executorId: 'dev-1',
    executorName: 'Studio',
    executorOnline: true,
    title: 'Thread',
    preview: null,
    workingDir: null,
    projectDir: null,
    projectName: null,
    agentKind: 'claude-code',
    model: null,
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe('buddies', () => {
  it('parses local-db:bots:list rows (remote sessions and personalSessions) and excludes archived bots', () => {
    const bots = parseRemoteBots([
      {
        id: 'bot-cindy',
        name: 'Cindy',
        avatar: 'sparkles',
        avatarColor: '#7c3aed',
        status: 'active',
        canonicalSessionId: 'sess-main',
        sessions: [
          { id: 'sess-main', role: 'canonical', status: 'active' },
          { id: 'sess-hist', role: 'history', status: 'archived' },
          { id: 'sess-dm', role: 'thread', status: 'active' },
          { id: 'sess-del', role: 'thread', status: 'deleted' },
        ],
      },
      {
        id: 'bot-legacy',
        name: 'Legacy',
        status: 'active',
        personalSessions: [{ id: 'sess-legacy', role: 'canonical' }],
      },
      { id: 'bot-old', name: 'Archived', status: 'archived' },
    ]);

    expect(bots).toHaveLength(2);
    expect(bots[0]).toMatchObject({
      botId: 'bot-cindy',
      name: 'Cindy',
      canonicalSessionId: 'sess-main',
      sessionIds: ['sess-main', 'sess-hist', 'sess-dm'],
    });
    expect(bots[1]).toMatchObject({
      botId: 'bot-legacy',
      sessionIds: ['sess-legacy'],
    });
  });

  it('carries each device read position, keeps "never read" apart from "not reported", and drops it from restored rosters', () => {
    const item = (id: string, display: Record<string, unknown>) => ({
      ref: { collectionId: 'teammates', kind: 'bot', id },
      display: { title: id, status: { label: 'Available' }, ...display },
      links: [{ rel: 'conversation', target: { kind: 'session', sessionId: `s-${id}` } }],
    });
    const parsed = parseTeammatesCollection({
      collectionId: 'teammates',
      items: [item('read', { lastReadAt: 5000 }), item('never', { lastReadAt: 0 }), item('old-host', {})],
    });
    expect(parsed?.map((bot) => bot.lastReadAt)).toEqual([5000, 0, undefined]);

    const cindyOn = (executorId: string, lastReadAt: number): BuddyProfile => ({
      id: `${executorId}::cindy-default`,
      botId: 'cindy-default',
      executorId,
      executorName: executorId,
      executorOnline: true,
      name: 'Cindy',
      description: null,
      avatar: null,
      avatarColor: null,
      status: 'active',
      canonicalSessionId: 'main',
      canonicalThreadId: `${executorId}::main`,
      sessionIds: ['main'],
      readMarks: [
        { executorId, botId: 'cindy-default', threadId: `${executorId}::main`, lastReadAt },
      ],
      lastActivityAt: 1,
      running: false,
      needsYou: false,
    });
    const merged = mergeBuddiesAcrossRunners([cindyOn('mac-a', 100), cindyOn('mac-b', 200)]);
    expect(merged).toHaveLength(1);
    expect(findBuddyReadMark(merged, 'mac-a::main')?.lastReadAt).toBe(100);
    expect(findBuddyReadMark(merged, 'mac-b::main')?.lastReadAt).toBe(200);
    expect(findBuddyReadMark(merged, 'mac-c::main')).toBeUndefined();

    const agg = new BrowserThreadAggregator({} as never);
    agg.hydrateFromCache({ buddies: [cindyOn('mac-a', 100)] } as never);
    expect(agg.getCachedBuddies('mac-a')).toHaveLength(1);
    expect(findBuddyReadMark(agg.getCachedBuddies(), 'mac-a::main')).toBeUndefined();
  });

  it('parses maker:remote-resources:list teammates items with status, pinnedAt, preview, activityAt, and conversation links', () => {
    const parsed = parseTeammatesCollection({
      collectionId: 'teammates',
      revision: 'rev-1',
      items: [
        {
          ref: { collectionId: 'teammates', kind: 'bot', id: 'ruk' },
          display: {
            title: 'Ruk',
            subtitle: 'Infra Partner',
            preview: 'Moved to siena',
            timestamp: 9000,
            lastReplyAt: 4000,
            pinned: true,
            pinnedAt: 12000,
            avatar: { kind: 'emoji', value: '🦊', color: 'amber' },
            status: { label: { fallback: 'Available' }, tone: 'positive' },
          },
          links: [
            { rel: 'conversation', target: { kind: 'session', sessionId: 'sess-siena' } },
            { rel: 'following', target: { kind: 'session', sessionId: 'sess-task-1' } },
          ],
          revision: 'r1',
        },
        {
          ref: { collectionId: 'teammates', kind: 'bot', id: 'paused-bot' },
          display: {
            title: { fallback: 'Paused Buddy' },
            pinned: true,
            status: { label: 'Paused', tone: 'neutral' },
          },
          links: [],
          revision: 'r2',
        },
        {
          ref: { collectionId: 'teammates', kind: 'bot', id: 'archived-bot' },
          display: {
            title: 'Old Buddy',
            status: { label: { fallback: 'Archived' }, tone: 'neutral' },
          },
          links: [],
          revision: 'r3',
        },
      ],
    });

    expect(parsed).toEqual([
      {
        botId: 'ruk',
        templateId: null,
        name: 'Ruk',
        description: 'Infra Partner',
        preview: 'Moved to siena',
        avatar: '🦊',
        avatarColor: 'amber',
        status: 'active',
        canonicalSessionId: 'sess-siena',
        sessionIds: ['sess-siena'],
        pinnedAt: 12000,
        activityAt: 9000,
        lastReplyAt: 4000,
      },
      {
        botId: 'paused-bot',
        templateId: null,
        name: 'Paused Buddy',
        description: null,
        preview: null,
        avatar: null,
        avatarColor: null,
        status: 'paused',
        canonicalSessionId: null,
        sessionIds: [],
        pinnedAt: 1,
        activityAt: 0,
      },
    ]);
    expect(parseTeammatesCollection([])).toBeNull();
    expect(parseTeammatesCollection({ collectionId: 'plugins', items: [] })).toBeNull();
  });

  it('picks cached last Buddy first, otherwise falls back to most recently active Buddy', () => {
    const cindy = makeBuddy({ id: 'dev-1::cindy', botId: 'cindy', name: 'Cindy', lastActivityAt: 1000 });
    const clara = makeBuddy({ id: 'dev-1::clara', botId: 'clara', name: 'Clara', lastActivityAt: 5000 });

    // No cached preference -> latest conversation timestamp wins (Clara)
    expect(pickDefaultBuddy([cindy, clara], null)?.id).toBe('dev-1::clara');

    // Cached preference -> respects last visited Buddy (Cindy)
    expect(pickDefaultBuddy([cindy, clara], 'dev-1::cindy')?.id).toBe('dev-1::cindy');

    // Cached preference missing from current list -> falls back to latest active Buddy
    expect(pickDefaultBuddy([cindy, clara], 'dev-1::deleted')?.id).toBe('dev-1::clara');
  });

  it('orders Buddy threads with canonical thread first and picks it as primary', () => {
    const buddy = makeBuddy({
      id: 'dev-1::cindy',
      botId: 'cindy',
      name: 'Cindy',
      canonicalSessionId: 's-canon',
      canonicalThreadId: 'dev-1::s-canon',
      sessionIds: ['s-canon', 's-routine'],
      lastActivityAt: 5000,
    });
    const threads = [
      makeThread({ id: 'dev-1::s-routine', sessionId: 's-routine', companionId: 'cindy', isBuddyThread: true, updatedAt: 5000 }),
      makeThread({ id: 'dev-1::s-canon', sessionId: 's-canon', companionId: 'cindy', isBuddyThread: true, updatedAt: 3000 }),
      makeThread({ id: 'dev-1::s-code', sessionId: 's-code', projectName: 'cindy', updatedAt: 9000 }),
    ];

    expect(listThreadsForBuddy(threads, buddy).map((t) => t.sessionId)).toEqual(['s-canon', 's-routine']);
    expect(pickPrimaryThreadForBuddy(threads, buddy)?.sessionId).toBe('s-canon');
  });

  it('collapses built-in cindy-default bots across multiple runners into one Cindy rail entry', () => {
    const cindyMacA = makeBuddy({
      id: 'dev-a::cindy-default',
      botId: 'cindy-default',
      executorId: 'dev-a',
      executorName: 'Mac Studio',
      name: 'Cindy',
      canonicalSessionId: 's-a',
      canonicalThreadId: 'dev-a::s-a',
      sessionIds: ['s-a'],
      lastReplyAt: 1800,
      lastActivityAt: 9000,
    });
    const cindyMacB = makeBuddy({
      id: 'dev-b::cindy-default',
      botId: 'cindy-default',
      executorId: 'dev-b',
      executorName: 'MacBook',
      name: 'Cindy',
      canonicalSessionId: 's-b',
      canonicalThreadId: 'dev-b::s-b',
      lastReplyAt: 2800,
      sessionIds: ['s-b'],
      lastActivityAt: 3000,
    });
    const customClara = makeBuddy({
      id: 'dev-a::bot-clara',
      botId: 'bot-clara',
      executorId: 'dev-a',
      executorName: 'Mac Studio',
      name: 'Clara',
      lastActivityAt: 5000,
    });

    const merged = mergeBuddiesAcrossRunners([cindyMacA, cindyMacB, customClara]);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({
      id: BUILTIN_CINDY_BUDDY_ID,
      name: 'Cindy',
      canonicalThreadId: 'dev-a::s-a',
      lastActivityAt: 9000,
      lastReplyAt: 2800,
    });
    expect(merged[1]?.name).toBe('Clara');

    const threads = [
      makeThread({ id: 'dev-a::s-a', sessionId: 's-a', executorId: 'dev-a', companionId: 'cindy-default', updatedAt: 9000 }),
      makeThread({ id: 'dev-b::s-b', sessionId: 's-b', executorId: 'dev-b', companionId: 'cindy-default', updatedAt: 3000 }),
    ];
    expect(listThreadsForBuddy(threads, merged[0]!).map((t) => t.id)).toEqual(['dev-a::s-a', 'dev-b::s-b']);
  });

  // Basis: PR #167 review — in Archived display mode, hidden tabs skip background push syncs and
  //   must recompute Buddy attention against the mode-independent active threads cache using full
  //   Buddy member matching (`listThreadsForBuddy`), so archiving/deleting member A never clears
  //   attention while active member B still needs user input.
  // Coverage gap: prior tests did not cover terminal-patch Buddy attention reconciliation across
  //   multi-member / cross-runner Buddies or canonical thread removal.
  // Minimal failing input: cross-runner Buddy with member A (`dev-a::s-a`, canonical) and member B
  //   (`dev-b::s-b`, active + `needsYou: true` matched via `memberKeys`/`companionId`), then delete
  //   member A followed by archiving member B.
  // Tier: unit
  it('preserves Buddy attention for remaining active members when another member is archived or deleted', () => {
    const merged = mergeBuddiesAcrossRunners([
      makeBuddy({
        id: 'dev-a::bot-cindy',
        botId: 'cindy-default',
        name: 'Cindy',
        executorId: 'dev-a',
        canonicalSessionId: 's-a',
        canonicalThreadId: 'dev-a::s-a',
        sessionIds: ['s-a'],
        needsYou: true,
        lastActivityAt: 9000,
      }),
      makeBuddy({
        id: 'dev-b::bot-cindy',
        botId: 'cindy-default',
        name: 'Cindy',
        executorId: 'dev-b',
        canonicalSessionId: 's-b',
        canonicalThreadId: 'dev-b::s-b',
        sessionIds: ['s-b'],
        needsYou: true,
        lastActivityAt: 5000,
      }),
    ]);

    // Active threads cache (independent of Archived UI view): member A removed/patched, member B
    // on another runner is still active and needs user input (matched via memberKeys/companionId).
    const activeThreads = [
      makeThread({
        id: 'dev-b::s-b',
        sessionId: 's-b',
        executorId: 'dev-b',
        companionId: 'cindy-default',
        needsYou: true,
        updatedAt: 5000,
      }),
    ];

    const afterDeleteA = reconcileBuddyAttentionAfterTerminalThreadPatch(
      merged,
      activeThreads,
      'dev-a::s-a',
    );
    expect(afterDeleteA.changed).toBe(true);
    expect(afterDeleteA.buddies[0]!.needsYou).toBe(true);
    expect(afterDeleteA.buddies[0]!.canonicalThreadId).toBeNull();
    expect(afterDeleteA.badgeUpdates).toEqual([
      { key: 'dev-a::s-a', needsAttention: false },
      { key: `buddy:${merged[0]!.id}`, needsAttention: true },
    ]);

    // Once remaining active member B is also archived, Buddy attention and badge clear cleanly.
    const afterArchiveB = reconcileBuddyAttentionAfterTerminalThreadPatch(
      afterDeleteA.buddies,
      activeThreads,
      'dev-b::s-b',
    );
    expect(afterArchiveB.changed).toBe(true);
    expect(afterArchiveB.buddies[0]!.needsYou).toBe(false);
    expect(afterArchiveB.badgeUpdates).toEqual([
      { key: `buddy:${merged[0]!.id}`, needsAttention: false },
    ]);
  });

  it('rebuilds merged Cindy membership and canonical pointers when deleting the primary member', () => {
    const merged = mergeBuddiesAcrossRunners([
      makeBuddy({
        id: 'dev-a::bot-cindy',
        botId: 'cindy-default',
        name: 'Cindy',
        executorId: 'dev-a',
        executorName: 'Studio',
        canonicalSessionId: 's-a',
        canonicalThreadId: 'dev-a::s-a',
        sessionIds: ['s-a'],
        lastActivityAt: 9000,
      }),
      makeBuddy({
        id: 'dev-b::bot-cindy',
        botId: 'cindy-default',
        name: 'Cindy',
        executorId: 'dev-b',
        executorName: 'Linux',
        canonicalSessionId: 's-b',
        canonicalThreadId: 'dev-b::s-b',
        sessionIds: ['s-b'],
        lastActivityAt: 5000,
      }),
    ]);

    const threads = [
      makeThread({ id: 'dev-a::s-a', sessionId: 's-a', executorId: 'dev-a', executorName: 'Studio', companionId: 'cindy-default', updatedAt: 9000 }),
      makeThread({ id: 'dev-b::s-b', sessionId: 's-b', executorId: 'dev-b', executorName: 'Linux', companionId: 'cindy-default', updatedAt: 5000 }),
    ];

    const remaining = removeBuddyMemberFromList(
      merged,
      threads,
      [
        {
          deviceId: 'dev-b',
          name: 'Linux',
          online: true,
          remoteControlEnabled: true,
          busy: false,
          platform: 'linux',
          appVersion: '0.19.4',
          lastSeenAt: 1000,
          transport: 'agent-net',
          path: 'p2p-direct',
          rttMs: 12,
          linked: true,
          isSelf: false,
        },
      ],
      BUILTIN_CINDY_BUDDY_ID,
      'dev-a',
      'cindy-default',
    );

    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({
      id: BUILTIN_CINDY_BUDDY_ID,
      executorId: 'dev-b',
      botId: 'cindy-default',
      executorName: 'Linux',
      canonicalThreadId: 'dev-b::s-b',
      canonicalSessionId: 's-b',
      sessionIds: ['s-b'],
      memberThreadIds: ['dev-b::s-b'],
      memberKeys: [{ executorId: 'dev-b', botId: 'cindy-default' }],
    });
  });

  it('deduplicates migrated custom buddies sharing botId across devices even with different canonicalSessionIds', () => {
    const oldOffline = makeBuddy({
      id: 'old-mac::tap',
      botId: 'tap',
      name: 'Tap',
      executorId: 'old-mac',
      executorName: 'Old Mac',
      executorOnline: false,
      canonicalSessionId: 'sess-shared',
      canonicalThreadId: 'old-mac::sess-shared',
      sessionIds: ['sess-shared'],
      lastActivityAt: 100,
    });
    const newOnline = makeBuddy({
      id: 'new-mini::tap',
      botId: 'tap',
      name: 'Tap',
      executorId: 'new-mini',
      executorName: 'New Mini',
      executorOnline: true,
      canonicalSessionId: 'sess-shared',
      canonicalThreadId: 'new-mini::sess-shared',
      sessionIds: ['sess-shared'],
      lastActivityAt: 200,
    });
    const distinctBotOffline = makeBuddy({
      id: 'old-mac::other',
      botId: 'other',
      name: 'Tap',
      executorId: 'old-mac',
      executorOnline: false,
      canonicalSessionId: 'sess-distinct',
      canonicalThreadId: 'old-mac::sess-distinct',
      sessionIds: ['sess-distinct'],
      lastActivityAt: 150,
    });

    const merged = mergeBuddiesAcrossRunners([
      { ...oldOffline, sessionIds: ['sess-shared', 'sess-old-only'], needsYou: true },
      newOnline,
      distinctBotOffline,
    ]);
    expect(merged.map((b) => b.id)).toEqual(['new-mini::tap', 'old-mac::other']);
    expect(merged[0]?.migratedMemberKeys).toEqual([{ executorId: 'old-mac', botId: 'tap' }]);
    expect(merged[0]?.migratedCanonicalThreadIds).toEqual(['old-mac::sess-shared']);
    expect(merged[0]?.memberThreadIds).toEqual(['new-mini::sess-shared', 'old-mac::sess-old-only']);
    expect(merged[0]?.needsYou).toBe(true);

    const cloudOldEvora = makeBuddy({
      id: 'evora::ruk',
      botId: 'ruk',
      name: 'Ruk',
      executorId: 'evora',
      executorName: 'evora',
      executorOnline: false,
      canonicalSessionId: 'sess-evora',
      canonicalThreadId: 'evora::sess-evora',
      sessionIds: ['sess-evora'],
      lastActivityAt: 500,
      needsYou: true,
    });
    const cloudNewSiena = makeBuddy({
      id: 'siena::ruk',
      botId: 'ruk',
      name: 'Ruk',
      executorId: 'siena',
      executorName: 'siena',
      executorOnline: true,
      canonicalSessionId: 'sess-siena',
      canonicalThreadId: 'siena::sess-siena',
      sessionIds: ['sess-siena'],
      lastActivityAt: 400,
      needsYou: false,
    });
    const cloudMerged = mergeBuddiesAcrossRunners([cloudOldEvora, cloudNewSiena]);
    expect(cloudMerged.map((b) => b.id)).toEqual(['siena::ruk']);
    expect(cloudMerged[0]?.migratedMemberKeys).toEqual([{ executorId: 'evora', botId: 'ruk' }]);
    expect(cloudMerged[0]?.migratedCanonicalThreadIds).toEqual(['evora::sess-evora']);
    expect(cloudMerged[0]?.memberThreadIds).toEqual(['siena::sess-siena']);
    expect(cloudMerged[0]?.needsYou).toBe(false);

    const dualOnline = mergeBuddiesAcrossRunners([
      { ...cloudOldEvora, executorOnline: true, lastActivityAt: 100 },
      { ...cloudNewSiena, executorOnline: true, lastActivityAt: 200 },
    ]);
    expect(dualOnline.map((b) => b.id)).toEqual(['siena::ruk']);
    expect(dualOnline[0]?.migratedMemberKeys).toEqual([{ executorId: 'evora', botId: 'ruk' }]);

    const dualOffline = mergeBuddiesAcrossRunners([
      { ...cloudOldEvora, executorOnline: false, lastActivityAt: 100 },
      { ...cloudNewSiena, executorOnline: false, lastActivityAt: 200 },
    ]);
    expect(dualOffline.map((b) => b.id)).toEqual(['siena::ruk']);

    const sessionlessOnlineSiena = makeBuddy({
      id: 'siena::ruk',
      botId: 'ruk',
      name: 'Ruk',
      executorId: 'siena',
      executorName: 'siena',
      executorOnline: true,
      canonicalSessionId: null,
      canonicalThreadId: null,
      sessionIds: [],
      lastActivityAt: 999,
    });
    const preferUsableCanonical = mergeBuddiesAcrossRunners([
      { ...cloudOldEvora, executorOnline: true, lastActivityAt: 100 },
      sessionlessOnlineSiena,
    ]);
    expect(preferUsableCanonical.map((b) => b.id)).toEqual(['evora::ruk']);

    const taskAttentionMerged = mergeBuddiesAcrossRunners([
      { ...cloudOldEvora, executorOnline: true, lastActivityAt: 100, needsYou: true, hasNonCanonicalAttention: true },
      { ...cloudNewSiena, executorOnline: true, lastActivityAt: 200, needsYou: false, hasNonCanonicalAttention: false },
    ]);
    expect(taskAttentionMerged[0]?.id).toBe('siena::ruk');
    expect(taskAttentionMerged[0]?.needsYou).toBe(true);

    const hydratedClearedAttention = mergeBuddiesAcrossRunners([
      { ...cloudOldEvora, executorOnline: false, lastActivityAt: 100, needsYou: false, hasNonCanonicalAttention: true },
      { ...cloudNewSiena, executorOnline: true, lastActivityAt: 200, needsYou: false, hasNonCanonicalAttention: false },
    ]);
    expect(hydratedClearedAttention[0]?.needsYou).toBe(false);

    const migratedTaskThreads = [
      makeThread({
        id: 'siena::sess-siena',
        sessionId: 'sess-siena',
        executorId: 'siena',
        companionId: 'ruk',
        companionRole: 'canonical',
        isBuddyThread: true,
      }),
      makeThread({
        id: 'evora::sess-evora',
        sessionId: 'sess-evora',
        executorId: 'evora',
        companionId: 'ruk',
        companionRole: 'canonical',
        isBuddyThread: true,
        needsYou: true,
      }),
      makeThread({
        id: 'evora::sess-routine',
        sessionId: 'sess-routine',
        executorId: 'evora',
        companionId: 'ruk',
        companionRole: 'routine',
        isBuddyThread: true,
        needsYou: true,
      }),
    ];
    expect(listAttentionThreadsForBuddy(migratedTaskThreads, taskAttentionMerged[0]!).map((t) => t.id)).toEqual([
      'siena::sess-siena',
      'evora::sess-routine',
    ]);

    expect(pickBuddyForCanonicalSession([oldOffline, newOnline], 'sess-shared')?.executorId).toBe('new-mini');
    expect(pickBuddyForCanonicalSession([oldOffline, newOnline], 'sess-shared', 'old-mac')?.executorId).toBe('new-mini');
    expect(
      pickBuddyForCanonicalSession([{ ...oldOffline, executorOnline: true }, newOnline], 'sess-shared', 'old-mac')?.executorId,
    ).toBe('old-mac');
    expect(
      pickBuddyForCanonicalSession([oldOffline, { ...newOnline, executorOnline: false, lastActivityAt: 300 }], 'sess-shared')?.executorId,
    ).toBe('new-mini');
  });

  it('sorts pinned buddies ahead of unpinned buddies and propagates max pinnedAt on merged Cindy', () => {
    const cindyA = makeBuddy({
      id: 'dev-a::cindy-default',
      botId: 'cindy-default',
      executorId: 'dev-a',
      name: 'Cindy',
      lastActivityAt: 100,
      pinnedAt: 500,
    });
    const cindyB = makeBuddy({
      id: 'dev-b::cindy-default',
      botId: 'cindy-default',
      executorId: 'dev-b',
      name: 'Cindy',
      lastActivityAt: 200,
      pinnedAt: 1500,
    });
    const pinnedRuk = makeBuddy({
      id: 'siena::ruk',
      botId: 'ruk',
      executorId: 'siena',
      name: 'Ruk',
      lastActivityAt: 50,
      pinnedAt: 2000,
    });
    const unpinnedActive = makeBuddy({
      id: 'siena::clara',
      botId: 'clara',
      executorId: 'siena',
      name: 'Clara',
      lastActivityAt: 9999,
    });

    const merged = mergeBuddiesAcrossRunners([unpinnedActive, cindyA, cindyB, pinnedRuk]);
    expect(merged.map((b) => b.id)).toEqual(['siena::ruk', BUILTIN_CINDY_BUDDY_ID, 'siena::clara']);
    expect(merged[1]?.pinnedAt).toBe(1500);
  });

  it('orders active buddy tasks below the canonical chat using comparePartnerActiveTasks', () => {
    const buddy = makeBuddy({
      id: 'dev-a::clara',
      botId: 'clara',
      name: 'Clara',
      executorId: 'dev-a',
      canonicalSessionId: 's-main',
      canonicalThreadId: 'dev-a::s-main',
      sessionIds: ['s-main', 's-idle-new', 's-unread', 's-running', 's-awaiting'],
    });
    const threads = [
      makeThread({ id: 'dev-a::s-idle-new', sessionId: 's-idle-new', executorId: 'dev-a', companionId: 'clara', updatedAt: 900 }),
      makeThread({ id: 'dev-a::s-unread', sessionId: 's-unread', executorId: 'dev-a', companionId: 'clara', unreadAttention: true, updatedAt: 400 }),
      makeThread({ id: 'dev-a::s-running', sessionId: 's-running', executorId: 'dev-a', companionId: 'clara', running: true, updatedAt: 300 }),
      makeThread({ id: 'dev-a::s-awaiting', sessionId: 's-awaiting', executorId: 'dev-a', companionId: 'clara', needsYou: true, updatedAt: 200 }),
      makeThread({ id: 'dev-a::s-main', sessionId: 's-main', executorId: 'dev-a', companionId: 'clara', updatedAt: 100 }),
    ];
    expect(listThreadsForBuddy(threads, buddy).map((t) => t.id)).toEqual([
      'dev-a::s-main',
      'dev-a::s-awaiting',
      'dev-a::s-running',
      'dev-a::s-unread',
      'dev-a::s-idle-new',
    ]);
  });

  it('leaves a buddy task in place while an automatic run works in the background', () => {
    const buddy = makeBuddy({ sessionIds: ['s-older', 's-newer'], canonicalSessionId: null, canonicalThreadId: null });
    const at = 1_750_000_000_000;
    const executorId = buddy.executorId;
    const older = makeThread({ id: `${executorId}::s-older`, sessionId: 's-older', executorId, updatedAt: at });
    const newer = makeThread({ id: `${executorId}::s-newer`, sessionId: 's-newer', executorId, updatedAt: at + 1_000 });
    const running = { ...older, running: true, runningActivityAt: at + 3_600_000 };
    const order = (thread: UnifiedThread) => listThreadsForBuddy([thread, newer], buddy).map((t) => t.sessionId);
    expect(order({ ...running, autoRunStartedAtMs: at + 3_600_000 })).toEqual(['s-newer', 's-older']);
    expect(order(running)).toEqual(['s-older', 's-newer']);
  });

  it('orders running buddy tasks by runningActivityAt ahead of older running progress', () => {
    const buddy = makeBuddy({
      id: 'dev-a::clara',
      botId: 'clara',
      name: 'Clara',
      executorId: 'dev-a',
      canonicalSessionId: 's-main',
      canonicalThreadId: 'dev-a::s-main',
      sessionIds: ['s-main', 's-run-older-db', 's-run-newer-db'],
    });
    const threads = [
      makeThread({
        id: 'dev-a::s-run-newer-db',
        sessionId: 's-run-newer-db',
        executorId: 'dev-a',
        companionId: 'clara',
        running: true,
        updatedAt: 5_000,
      }),
      makeThread({
        id: 'dev-a::s-run-older-db',
        sessionId: 's-run-older-db',
        executorId: 'dev-a',
        companionId: 'clara',
        running: true,
        updatedAt: 1_000,
        runningActivityAt: 9_000,
      }),
      makeThread({
        id: 'dev-a::s-main',
        sessionId: 's-main',
        executorId: 'dev-a',
        companionId: 'clara',
        updatedAt: 100,
      }),
    ];
    expect(listThreadsForBuddy(threads, buddy).map((t) => t.id)).toEqual([
      'dev-a::s-main',
      'dev-a::s-run-older-db',
      'dev-a::s-run-newer-db',
    ]);
  });

  it('includes active routine buddy tasks in live attention membership while excluding them from personal chat selection', () => {
    const buddy = makeBuddy({
      id: 'dev-a::clara',
      botId: 'clara',
      name: 'Clara',
      executorId: 'dev-a',
      canonicalSessionId: 's-main',
      canonicalThreadId: 'dev-a::s-main',
      sessionIds: ['s-main'],
    });
    const threads = [
      makeThread({
        id: 'dev-a::s-main',
        sessionId: 's-main',
        executorId: 'dev-a',
        companionId: 'clara',
        companionRole: 'canonical',
        isBuddyThread: true,
        updatedAt: 100,
      }),
      makeThread({
        id: 'dev-a::s-routine',
        sessionId: 's-routine',
        executorId: 'dev-a',
        companionId: 'clara',
        companionRole: 'routine',
        isBuddyThread: true,
        needsYou: true,
        updatedAt: 200,
      }),
      makeThread({
        id: 'dev-a::s-collab',
        sessionId: 's-collab',
        executorId: 'dev-a',
        companionId: 'clara',
        companionRole: 'collab',
        isBuddyThread: false,
        needsYou: true,
        updatedAt: 300,
      }),
    ];

    expect(listThreadsForBuddy(threads, buddy).map((t) => t.id)).toEqual(['dev-a::s-main']);
    expect(listAttentionThreadsForBuddy(threads, buddy).map((t) => t.id)).toEqual([
      'dev-a::s-main',
      'dev-a::s-routine',
    ]);

    const buddyWithRoutineAttention = makeBuddy({
      ...buddy,
      needsYou: true,
    });
    const archivedRoutine = { ...threads[1]!, status: 'archived' as const };
    const afterArchive = reconcileBuddyAttentionAfterTerminalThreadPatch(
      [buddyWithRoutineAttention],
      [threads[0]!, archivedRoutine],
      archivedRoutine.id,
      archivedRoutine,
    );
    expect(afterArchive.changed).toBe(true);
    expect(afterArchive.buddies[0]?.needsYou).toBe(false);
    expect(afterArchive.badgeUpdates).toEqual([{ key: 'dev-a::s-main', needsAttention: false }]);

    const afterDelete = reconcileBuddyAttentionAfterTerminalThreadPatch(
      [buddyWithRoutineAttention],
      [threads[0]!],
      threads[1]!.id,
      threads[1]!,
    );
    expect(afterDelete.changed).toBe(true);
    expect(afterDelete.buddies[0]?.needsYou).toBe(false);
    expect(afterDelete.badgeUpdates).toEqual([{ key: 'dev-a::s-main', needsAttention: false }]);
  });

  it('clears migrated task attention on terminal archive/delete patches while ignoring obsolete migrated canonical chats', () => {
    const mergedRuk = makeBuddy({
      id: 'siena::ruk',
      botId: 'ruk',
      name: 'ruk',
      executorId: 'siena',
      canonicalSessionId: 'sess-siena',
      canonicalThreadId: 'siena::sess-siena',
      sessionIds: ['sess-siena'],
      migratedMemberKeys: [{ executorId: 'evora', botId: 'ruk' }],
      migratedCanonicalThreadIds: ['evora::sess-evora'],
      needsYou: true,
      hasNonCanonicalAttention: true,
    });
    const sienaCanonical = makeThread({
      id: 'siena::sess-siena',
      sessionId: 'sess-siena',
      executorId: 'siena',
      companionId: 'ruk',
      companionRole: 'canonical',
      isBuddyThread: true,
      needsYou: false,
      updatedAt: 200,
    });
    const evoraRoutine = makeThread({
      id: 'evora::sess-routine',
      sessionId: 'sess-routine',
      executorId: 'evora',
      companionId: 'ruk',
      companionRole: 'routine',
      isBuddyThread: true,
      needsYou: true,
      updatedAt: 300,
    });
    const obsoleteEvoraCanonical = makeThread({
      id: 'evora::sess-evora',
      sessionId: 'sess-evora',
      executorId: 'evora',
      companionId: 'ruk',
      companionRole: 'canonical',
      isBuddyThread: true,
      needsYou: true,
      updatedAt: 100,
    });

    const afterObsoleteCanonicalDelete = reconcileBuddyAttentionAfterTerminalThreadPatch(
      [mergedRuk],
      [sienaCanonical, evoraRoutine],
      obsoleteEvoraCanonical.id,
      obsoleteEvoraCanonical,
    );
    expect(afterObsoleteCanonicalDelete.changed).toBe(false);
    expect(afterObsoleteCanonicalDelete.buddies[0]?.needsYou).toBe(true);

    const archivedRoutine = { ...evoraRoutine, status: 'archived' as const };
    const afterRoutineArchive = reconcileBuddyAttentionAfterTerminalThreadPatch(
      [mergedRuk],
      [sienaCanonical, archivedRoutine],
      archivedRoutine.id,
      archivedRoutine,
    );
    expect(afterRoutineArchive.changed).toBe(true);
    expect(afterRoutineArchive.buddies[0]?.needsYou).toBe(false);
    expect(afterRoutineArchive.buddies[0]?.hasNonCanonicalAttention).toBe(false);
    expect(afterRoutineArchive.badgeUpdates).toEqual([
      { key: 'siena::sess-siena', needsAttention: false },
    ]);

    const afterRoutineDelete = reconcileBuddyAttentionAfterTerminalThreadPatch(
      [mergedRuk],
      [sienaCanonical],
      evoraRoutine.id,
      evoraRoutine,
    );
    expect(afterRoutineDelete.changed).toBe(true);
    expect(afterRoutineDelete.buddies[0]?.needsYou).toBe(false);
    expect(afterRoutineDelete.buddies[0]?.hasNonCanonicalAttention).toBe(false);
    expect(afterRoutineDelete.badgeUpdates).toEqual([
      { key: 'siena::sess-siena', needsAttention: false },
    ]);
  });
});
