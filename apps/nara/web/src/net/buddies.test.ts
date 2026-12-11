import { describe, expect, it } from 'vitest';
import type { BuddyProfile, UnifiedThread } from '../types';
import {
  BUILTIN_CINDY_BUDDY_ID,
  listThreadsForBuddy,
  mergeBuddiesAcrossRunners,
  parseRemoteBots,
  pickDefaultBuddy,
  pickPrimaryThreadForBuddy,
  reconcileBuddyAttentionAfterTerminalThreadPatch,
  removeBuddyMemberFromList,
} from './buddies';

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
});
