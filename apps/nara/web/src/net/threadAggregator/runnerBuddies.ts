import { makeThreadKey } from '../../threadKey';
import type { BuddyProfile, RunnerDevice } from '../../types';
import { isBuiltinCindyBot, makeBuddyKey, type parseRemoteBots } from '../buddies';
import { extractSessionId, isTeammateTaskRole } from './normalize';
import type { ThreadAggregatorContext } from './types';

export type ParsedRemoteBots = ReturnType<typeof parseRemoteBots>;

export function collectCachedBotSessions(
  ctx: ThreadAggregatorContext,
  deviceId: string,
): Map<string, string> {
  const cachedBotIdBySession = new Map<string, string>();
  for (const cached of ctx.buddyCache.values()) {
    if (cached.executorId !== deviceId) continue;
    if (cached.canonicalSessionId) {
      cachedBotIdBySession.set(cached.canonicalSessionId, cached.botId);
    }
    for (const sid of cached.sessionIds) {
      cachedBotIdBySession.set(sid, cached.botId);
    }
  }
  return cachedBotIdBySession;
}

export function buildBotSessionIndex(
  botsRosterComplete: boolean,
  remoteBots: ParsedRemoteBots,
  cachedBotIdBySession: ReadonlyMap<string, string>,
): Map<string, string> {
  const botIdBySession = new Map<string, string>(botsRosterComplete ? [] : cachedBotIdBySession);
  for (const bot of remoteBots) {
    for (const sid of bot.sessionIds) {
      botIdBySession.set(sid, bot.botId);
    }
  }
  return botIdBySession;
}

export function mergeUniqueBuddyRows(
  sessionRows: Record<string, unknown>[],
  existingSessionIds: Set<string>,
  extraRows: readonly Record<string, unknown>[],
): void {
  for (const row of extraRows) {
    const sid = extractSessionId(row);
    if (!sid || existingSessionIds.has(sid)) continue;
    if (typeof row.status === 'string' && row.status === 'deleted') continue;
    existingSessionIds.add(sid);
    sessionRows.push(row);
  }
}

function mergeMigratedAliasesIntoProfile(
  target: BuddyProfile,
  sourceMembers: readonly { executorId: string; botId: string }[],
  sourceCanonicalThreads: readonly string[],
): BuddyProfile {
  const ownKey = makeBuddyKey(target.executorId, target.botId);
  const members = new Map<string, { executorId: string; botId: string }>();
  for (const member of [...(target.migratedMemberKeys ?? []), ...sourceMembers]) {
    const key = makeBuddyKey(member.executorId, member.botId);
    if (key !== ownKey) members.set(key, member);
  }
  const canonicalThreads = new Set<string>(target.migratedCanonicalThreadIds ?? []);
  for (const tid of sourceCanonicalThreads) {
    if (tid && tid !== target.canonicalThreadId) canonicalThreads.add(tid);
  }
  return {
    ...target,
    ...(members.size > 0
      ? { migratedMemberKeys: [...members.values()] }
      : { migratedMemberKeys: undefined }),
    ...(canonicalThreads.size > 0
      ? { migratedCanonicalThreadIds: [...canonicalThreads] }
      : { migratedCanonicalThreadIds: undefined }),
  };
}

export function reconcileRunnerBuddies(
  ctx: ThreadAggregatorContext,
  runner: RunnerDevice,
  botsRosterComplete: boolean,
  remoteBots: ParsedRemoteBots,
  botIdBySession: ReadonlyMap<string, string>,
): string[] {
  const aliasUpdatedRunnerIds = new Set<string>();
  const seenBuddyIds = new Set<string>();
  const byBotId = new Map<string, BuddyProfile>();
  if (!botsRosterComplete) {
    for (const cached of ctx.buddyCache.values()) {
      if (cached.executorId !== runner.deviceId) continue;
      seenBuddyIds.add(cached.id);
      byBotId.set(cached.botId, {
        ...cached,
        executorName: runner.name,
        executorOnline: true,
        sessionIds: [...cached.sessionIds],
        running: false,
        needsYou: false,
        hasNonCanonicalAttention: false,
      });
    }
  }
  for (const bot of remoteBots) {
    const bKey = makeBuddyKey(runner.deviceId, bot.botId);
    const prev = ctx.buddyCache.get(bKey);
    const pendingAlias = !isBuiltinCindyBot(bot)
      ? ctx.pendingMigratedAliases.get(bot.botId)
      : undefined;
    if (pendingAlias) {
      ctx.pendingMigratedAliases.delete(bot.botId);
    }
    const canonicalThreadId = bot.canonicalSessionId
      ? makeThreadKey(runner.deviceId, bot.canonicalSessionId)
      : null;
    const baseProfile: BuddyProfile = {
      id: bKey,
      botId: bot.botId,
      templateId: bot.templateId,
      executorId: runner.deviceId,
      executorName: runner.name,
      executorOnline: true,
      name: bot.name,
      description: bot.description,
      ...(bot.preview ? { lastMessagePreview: bot.preview } : {}),
      avatar: bot.avatar,
      avatarColor: bot.avatarColor,
      status: bot.status,
      canonicalSessionId: bot.canonicalSessionId,
      canonicalThreadId,
      sessionIds: [...bot.sessionIds],
      ...(bot.pinnedAt ? { pinnedAt: bot.pinnedAt } : {}),
      lastReplyAt: bot.lastReplyAt,
      ...(bot.lastReadAt !== undefined && canonicalThreadId
        ? {
            readMarks: [
              {
                executorId: runner.deviceId,
                botId: bot.botId,
                threadId: canonicalThreadId,
                lastReadAt: bot.lastReadAt,
              },
            ],
          }
        : {}),
      lastActivityAt: bot.activityAt && bot.activityAt > 0 ? bot.activityAt : 0,
      running: false,
      needsYou: false,
      hasNonCanonicalAttention: false,
    };
    const nextProfile = mergeMigratedAliasesIntoProfile(
      baseProfile,
      [...(prev?.migratedMemberKeys ?? []), ...(pendingAlias?.members ?? [])],
      [...(prev?.migratedCanonicalThreadIds ?? []), ...(pendingAlias?.canonicalThreadIds ?? [])],
    );
    seenBuddyIds.add(bKey);
    byBotId.set(bot.botId, nextProfile);
  }
  const allRunnerCached = [...ctx.cache.values()].filter((t) => t.executorId === runner.deviceId);
  for (const t of allRunnerCached) {
    const bid = t.companionId ?? botIdBySession.get(t.sessionId) ?? null;
    if (!bid) continue;
    if (isTeammateTaskRole(t.companionRole)) {
      if (t.isBuddyThread && t.status === 'active') {
        const profile = byBotId.get(bid);
        if (profile) {
          if (t.running) profile.running = true;
          if (t.needsYou) {
            profile.needsYou = true;
            profile.hasNonCanonicalAttention = true;
          }
        }
      }
      continue;
    }
    let profile = byBotId.get(bid);
    if (!profile) {
      if (botsRosterComplete) continue;
      const bKey = makeBuddyKey(runner.deviceId, bid);
      seenBuddyIds.add(bKey);
      profile = {
        id: bKey,
        botId: bid,
        executorId: runner.deviceId,
        executorName: runner.name,
        executorOnline: true,
        name: t.projectName?.replace(/^Buddy\s+/i, '').trim() || 'Buddy',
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
        hasNonCanonicalAttention: false,
      };
      byBotId.set(bid, profile);
    }
    if (!profile.sessionIds.includes(t.sessionId)) {
      profile.sessionIds.push(t.sessionId);
    }
    if (t.updatedAt > profile.lastActivityAt) profile.lastActivityAt = t.updatedAt;
    if (t.running) profile.running = true;
    if (t.needsYou) {
      profile.needsYou = true;
      if (t.sessionId !== profile.canonicalSessionId) {
        profile.hasNonCanonicalAttention = true;
      }
    }
  }
  for (const profile of byBotId.values()) {
    ctx.buddyCache.set(profile.id, profile);
  }
  if (botsRosterComplete) {
    const removedCustom: BuddyProfile[] = [];
    for (const [bKey, cached] of ctx.buddyCache.entries()) {
      if (cached.executorId === runner.deviceId && !seenBuddyIds.has(bKey)) {
        if (!isBuiltinCindyBot(cached)) removedCustom.push(cached);
        ctx.buddyCache.delete(bKey);
      }
    }
    for (const removed of removedCustom) {
      const removedMembers = [
        ...(removed.memberKeys ?? [{ executorId: removed.executorId, botId: removed.botId }]),
        ...(removed.migratedMemberKeys ?? []),
      ];
      const removedCanonicalThreads = [
        ...(removed.canonicalThreadId ? [removed.canonicalThreadId] : []),
        ...(removed.canonicalThreadIds ?? []),
        ...(removed.migratedCanonicalThreadIds ?? []),
      ];
      let transferred = false;
      for (const [otherKey, other] of ctx.buddyCache.entries()) {
        if (
          other.executorId === runner.deviceId ||
          other.botId !== removed.botId ||
          isBuiltinCindyBot(other)
        ) {
          continue;
        }
        ctx.buddyCache.set(
          otherKey,
          mergeMigratedAliasesIntoProfile(other, removedMembers, removedCanonicalThreads),
        );
        if (ctx.liveSyncedBuddyRunners.has(other.executorId)) {
          aliasUpdatedRunnerIds.add(other.executorId);
        }
        transferred = true;
      }
      if (!transferred) {
        const existingPending = ctx.pendingMigratedAliases.get(removed.botId);
        const memberMap = new Map<string, { executorId: string; botId: string }>();
        for (const member of [...(existingPending?.members ?? []), ...removedMembers]) {
          memberMap.set(makeBuddyKey(member.executorId, member.botId), member);
        }
        const canonicalSet = new Set<string>([
          ...(existingPending?.canonicalThreadIds ?? []),
          ...removedCanonicalThreads,
        ]);
        ctx.pendingMigratedAliases.set(removed.botId, {
          members: [...memberMap.values()],
          canonicalThreadIds: [...canonicalSet],
        });
      }
    }
  }
  return [...aliasUpdatedRunnerIds];
}
