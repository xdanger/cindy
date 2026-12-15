import { makeThreadKey } from '../../threadKey';
import type { BuddyProfile, RunnerDevice } from '../../types';
import { makeBuddyKey, type parseRemoteBots } from '../buddies';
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
  botsFetchOk: boolean,
  remoteBots: ParsedRemoteBots,
  cachedBotIdBySession: ReadonlyMap<string, string>,
): Map<string, string> {
  const botIdBySession = new Map<string, string>(botsFetchOk ? [] : cachedBotIdBySession);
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

export function reconcileRunnerBuddies(
  ctx: ThreadAggregatorContext,
  runner: RunnerDevice,
  botsFetchOk: boolean,
  remoteBots: ParsedRemoteBots,
  botIdBySession: ReadonlyMap<string, string>,
): void {
  const seenBuddyIds = new Set<string>();
  const byBotId = new Map<string, BuddyProfile>();
  if (!botsFetchOk) {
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
      });
    }
  }
  for (const bot of remoteBots) {
    const bKey = makeBuddyKey(runner.deviceId, bot.botId);
    seenBuddyIds.add(bKey);
    byBotId.set(bot.botId, {
      id: bKey,
      botId: bot.botId,
      templateId: bot.templateId,
      executorId: runner.deviceId,
      executorName: runner.name,
      executorOnline: true,
      name: bot.name,
      description: bot.description,
      avatar: bot.avatar,
      avatarColor: bot.avatarColor,
      status: bot.status,
      canonicalSessionId: bot.canonicalSessionId,
      canonicalThreadId: bot.canonicalSessionId
        ? makeThreadKey(runner.deviceId, bot.canonicalSessionId)
        : null,
      sessionIds: [...bot.sessionIds],
      lastActivityAt: 0,
      running: false,
      needsYou: false,
    });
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
          if (t.needsYou) profile.needsYou = true;
        }
      }
      continue;
    }
    let profile = byBotId.get(bid);
    if (!profile) {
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
      };
      byBotId.set(bid, profile);
    }
    if (!profile.sessionIds.includes(t.sessionId)) {
      profile.sessionIds.push(t.sessionId);
    }
    if (t.updatedAt > profile.lastActivityAt) profile.lastActivityAt = t.updatedAt;
    if (t.running) profile.running = true;
    if (t.needsYou) profile.needsYou = true;
  }
  for (const profile of byBotId.values()) {
    ctx.buddyCache.set(profile.id, profile);
  }
  if (botsFetchOk) {
    for (const [bKey, cached] of ctx.buddyCache.entries()) {
      if (cached.executorId === runner.deviceId && !seenBuddyIds.has(bKey)) {
        ctx.buddyCache.delete(bKey);
      }
    }
  }
}
