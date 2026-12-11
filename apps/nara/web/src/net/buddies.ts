/**
 * Buddy (Cindy Companion / Teammate) parsing, multi-device built-in Cindy collapsing,
 * session association, and default landing selection helpers.
 */
import type { BuddyProfile, RunnerDevice, UnifiedThread } from '../types';

export const LAST_BUDDY_STORAGE_KEY = 'nara_last_buddy_id';
export const BUILTIN_CINDY_BUDDY_ID = 'buddy:cindy';

export interface ParsedRemoteBot {
  botId: string;
  templateId: string | null;
  name: string;
  description: string | null;
  avatar: string | null;
  avatarColor: string | null;
  status: string;
  canonicalSessionId: string | null;
  sessionIds: string[];
}

function readStr(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function makeBuddyKey(executorId: string, botId: string): string {
  return `${executorId}::${botId}`;
}

/**
 * Matches Cindy Desktop's `isCindyDeviceBot`: every computer provisions its own
 * built-in `cindy-default` (or `templateId === 'cindy'`) teammate. On Nara's
 * runner-agnostic rail, those instances collapse into ONE single Cindy entry.
 */
export function isBuiltinCindyBot(bot: { botId: string; templateId?: string | null }): boolean {
  return bot.templateId === 'cindy' || bot.botId === 'cindy-default' || bot.botId === 'cindy';
}

/**
 * Parses `local-db:bots:list` remote projection rows into normalized bot descriptors.
 */
export function parseRemoteBots(raw: unknown): ParsedRemoteBot[] {
  const rows = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).bots)
      ? ((raw as Record<string, unknown>).bots as unknown[])
      : [];

  const out: ParsedRemoteBot[] = [];
  for (const item of rows) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const botId = readStr(obj.id) ?? readStr(obj.botId);
    if (!botId) continue;
    const status = readStr(obj.status) ?? 'active';
    if (status === 'archived' || status === 'deleted') continue;

    const canonicalSessionId = readStr(obj.canonicalSessionId);
    const sessionIds = new Set<string>();
    if (canonicalSessionId) sessionIds.add(canonicalSessionId);

    // Remote `local-db:bots:list` projects `sessions`; keep `personalSessions` as a fallback.
    const rawSessionLists = [obj.sessions, obj.personalSessions];
    for (const list of rawSessionLists) {
      if (!Array.isArray(list)) continue;
      for (const ps of list) {
        if (!ps || typeof ps !== 'object') continue;
        const row = ps as Record<string, unknown>;
        if (readStr(row.status) === 'deleted') continue;
        const sid = readStr(row.id) ?? readStr(row.sessionId);
        if (sid) sessionIds.add(sid);
      }
    }

    out.push({
      botId,
      templateId: readStr(obj.templateId),
      name: readStr(obj.name) ?? readStr(obj.displayName) ?? 'Buddy',
      description: readStr(obj.description),
      avatar: readStr(obj.avatar),
      avatarColor: readStr(obj.avatarColor),
      status,
      canonicalSessionId,
      sessionIds: [...sessionIds],
    });
  }
  return out;
}

/**
 * Collapses built-in `cindy-default` / `templateId === 'cindy'` instances across
 * multiple runners into a single `buddy:cindy` rail entry, picking the most
 * recently active online instance as primary while keeping all devices' threads accessible.
 */
export function mergeBuddiesAcrossRunners(buddies: readonly BuddyProfile[]): BuddyProfile[] {
  const builtinCindys: BuddyProfile[] = [];
  const customBuddies: BuddyProfile[] = [];

  for (const b of buddies) {
    if (isBuiltinCindyBot(b)) {
      builtinCindys.push(b);
    } else {
      customBuddies.push({
        ...b,
        memberKeys: b.memberKeys ?? [{ executorId: b.executorId, botId: b.botId }],
        memberThreadIds:
          b.memberThreadIds ?? b.sessionIds.map((sid) => `${b.executorId}::${sid}`),
      });
    }
  }

  if (builtinCindys.length === 0) {
    return sortBuddiesByActivity(customBuddies);
  }

  // Pick the most recently active (preferring online) Cindy instance as primary
  const ordered = [...builtinCindys].sort(
    (a, b) =>
      Number(b.executorOnline) - Number(a.executorOnline) ||
      b.lastActivityAt - a.lastActivityAt ||
      a.executorName.localeCompare(b.executorName, undefined, { sensitivity: 'base' }) ||
      a.id.localeCompare(b.id),
  );
  const primary = ordered[0]!;

  const memberKeys: Array<{ executorId: string; botId: string }> = [];
  const memberThreadIds = new Set<string>();
  const sessionIds = new Set<string>();
  let lastActivityAt = primary.lastActivityAt;
  let running = false;
  let needsYou = false;
  let anyOnline = false;

  for (const item of ordered) {
    memberKeys.push({ executorId: item.executorId, botId: item.botId });
    for (const sid of item.sessionIds) {
      sessionIds.add(sid);
      memberThreadIds.add(`${item.executorId}::${sid}`);
    }
    if (item.canonicalThreadId) memberThreadIds.add(item.canonicalThreadId);
    if (item.lastActivityAt > lastActivityAt) lastActivityAt = item.lastActivityAt;
    if (item.running) running = true;
    if (item.needsYou) needsYou = true;
    if (item.executorOnline) anyOnline = true;
  }

  const mergedCindy: BuddyProfile = {
    ...primary,
    id: BUILTIN_CINDY_BUDDY_ID,
    executorOnline: anyOnline,
    executorName:
      ordered.length > 1
        ? `${primary.executorName} (+${ordered.length - 1})`
        : primary.executorName,
    memberKeys,
    sessionIds: [...sessionIds],
    memberThreadIds: [...memberThreadIds],
    lastActivityAt,
    running,
    needsYou,
  };

  return sortBuddiesByActivity([mergedCindy, ...customBuddies]);
}

/**
 * Sorts buddies by most recent conversation activity descending, then name.
 */
export function sortBuddiesByActivity(buddies: readonly BuddyProfile[]): BuddyProfile[] {
  return [...buddies].sort(
    (a, b) =>
      b.lastActivityAt - a.lastActivityAt ||
      Number(b.executorOnline) - Number(a.executorOnline) ||
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) ||
      a.id.localeCompare(b.id),
  );
}

/**
 * Selects the default Buddy to land on:
 * 1. Cached last Buddy ID from browser storage (exact ID, or fallback by `botId`).
 * 2. Otherwise the Buddy with the latest conversation timestamp (reverse chronological order).
 */
export function pickDefaultBuddy(
  buddies: readonly BuddyProfile[],
  cachedBuddyId?: string | null,
): BuddyProfile | null {
  if (buddies.length === 0) return null;
  const sorted = sortBuddiesByActivity(buddies);
  const trimmed = cachedBuddyId?.trim() ?? '';
  if (trimmed) {
    const exact = sorted.find((b) => b.id === trimmed);
    if (exact) return exact;
    const sepIdx = trimmed.indexOf('::');
    const fallbackBotId = sepIdx > 0 ? trimmed.slice(sepIdx + 2) : trimmed;
    const byMember = sorted.find(
      (b) =>
        b.botId === fallbackBotId ||
        (b.memberKeys?.some((m) => `${m.executorId}::${m.botId}` === trimmed || m.botId === fallbackBotId) ?? false),
    );
    if (byMember) return byMember;
  }
  return sorted[0] ?? null;
}

/**
 * Filters threads belonging to a specific Buddy (across all merged runner instances
 * for built-in Cindy, or the single runner for custom Buddies), ordered with the
 * primary canonical thread first, then most recent activity descending.
 */
export function listThreadsForBuddy(
  threads: readonly UnifiedThread[],
  buddy: BuddyProfile,
): UnifiedThread[] {
  const memberPairs = buddy.memberKeys ?? [{ executorId: buddy.executorId, botId: buddy.botId }];
  const memberThreadSet = new Set(buddy.memberThreadIds ?? []);
  if (buddy.canonicalThreadId) memberThreadSet.add(buddy.canonicalThreadId);
  for (const sid of buddy.sessionIds) {
    memberThreadSet.add(`${buddy.executorId}::${sid}`);
  }

  return threads
    .filter((t) => {
      if (memberThreadSet.has(t.id)) return true;
      return memberPairs.some(
        (m) => t.executorId === m.executorId && t.companionId === m.botId,
      );
    })
    .sort((a, b) => {
      const aCanonical = a.id === buddy.canonicalThreadId ? 1 : 0;
      const bCanonical = b.id === buddy.canonicalThreadId ? 1 : 0;
      return bCanonical - aCanonical || b.updatedAt - a.updatedAt || b.createdAt - a.createdAt;
    });
}

/**
 * Picks the primary thread to open when selecting a Buddy:
 * prefers `canonicalThreadId`, otherwise the Buddy's most recently active thread.
 */
export function pickPrimaryThreadForBuddy(
  threads: readonly UnifiedThread[],
  buddy: BuddyProfile,
): UnifiedThread | null {
  const matching = listThreadsForBuddy(threads, buddy);
  if (matching.length === 0) return null;
  if (buddy.canonicalThreadId) {
    const canonical = matching.find((t) => t.id === buddy.canonicalThreadId);
    if (canonical) return canonical;
  }
  return matching[0] ?? null;
}

/**
 * Recomputes Buddy membership and PWA attention badge updates when a single thread receives a
 * terminal `archived` or `deleted` push patch. Uses `listThreadsForBuddy` against the mode-
 * independent active threads cache so Archived view never drops attention for remaining active
 * Buddy members (including cross-runner merged Buddies matched via `memberKeys` / `companionId`).
 */
export function reconcileBuddyAttentionAfterTerminalThreadPatch(
  buddies: readonly BuddyProfile[],
  activeThreads: readonly UnifiedThread[],
  removedThreadKey: string,
): {
  changed: boolean;
  buddies: BuddyProfile[];
  badgeUpdates: Array<{ key: string; needsAttention: boolean }>;
} {
  let changed = false;
  const badgeUpdates: Array<{ key: string; needsAttention: boolean }> = [];
  const nextBuddies = buddies.map((b) => {
    const matchedMembers = listThreadsForBuddy(activeThreads, b);
    const touchesCanonical = b.canonicalThreadId === removedThreadKey;
    const touchesMemberList = b.memberThreadIds?.includes(removedThreadKey) ?? false;
    const touchesSessionIds = b.sessionIds.some(
      (sid) => `${b.executorId}::${sid}` === removedThreadKey,
    );
    const touchesMatched = matchedMembers.some((t) => t.id === removedThreadKey);
    if (!touchesCanonical && !touchesMemberList && !touchesSessionIds && !touchesMatched) {
      return b;
    }
    changed = true;
    const remainingMemberThreadIds = b.memberThreadIds?.filter((id) => id !== removedThreadKey);
    const remainingSessionIds = b.sessionIds.filter(
      (sid) => `${b.executorId}::${sid}` !== removedThreadKey,
    );
    const remainingActiveMembers = matchedMembers.filter(
      (t) => t.id !== removedThreadKey && t.status !== 'archived',
    );
    const hasRemainingKnownMembers =
      remainingActiveMembers.length > 0 ||
      (remainingMemberThreadIds?.length ?? 0) > 0 ||
      remainingSessionIds.length > 0;
    const remainingNeedsYou =
      remainingActiveMembers.some((t) => t.needsYou) ||
      (activeThreads.length === 0 && hasRemainingKnownMembers && b.needsYou);
    const oldBadgeKey = b.canonicalThreadId ?? `buddy:${b.id}`;
    const nextCanonical = touchesCanonical ? null : b.canonicalThreadId;
    const newBadgeKey = nextCanonical ?? `buddy:${b.id}`;
    if (oldBadgeKey !== newBadgeKey) {
      badgeUpdates.push({ key: oldBadgeKey, needsAttention: false });
    }
    badgeUpdates.push({ key: newBadgeKey, needsAttention: remainingNeedsYou });
    return {
      ...b,
      ...(touchesCanonical ? { canonicalThreadId: null, canonicalSessionId: null } : {}),
      ...(touchesMemberList ? { memberThreadIds: remainingMemberThreadIds } : {}),
      ...(touchesSessionIds ? { sessionIds: remainingSessionIds } : {}),
      needsYou: remainingNeedsYou,
    };
  });
  return { changed, buddies: changed ? nextBuddies : [...buddies], badgeUpdates };
}

export function removeBuddyMemberFromList(
  buddies: readonly BuddyProfile[],
  threads: readonly UnifiedThread[],
  runners: readonly RunnerDevice[],
  deletedBuddyId: string,
  deletedDeviceId: string,
  deletedBotId: string,
): BuddyProfile[] {
  const runnerById = new Map(runners.map((runner) => [runner.deviceId, runner]));
  const remaining: BuddyProfile[] = [];
  for (const entry of buddies) {
    const members = entry.memberKeys ?? [{ executorId: entry.executorId, botId: entry.botId }];
    const filteredMembers = members.filter(
      (member) => !(member.executorId === deletedDeviceId && member.botId === deletedBotId),
    );
    if (filteredMembers.length === 0) continue;
    if (filteredMembers.length === members.length) {
      if (entry.id !== deletedBuddyId) remaining.push(entry);
      continue;
    }
    const deletedPrefix = `${deletedDeviceId}::`;
    const survivingMemberThreadIds = (entry.memberThreadIds ?? []).filter(
      (id) => !id.startsWith(deletedPrefix),
    );
    const matchingThreads = threads
      .filter((t) => {
        if (t.executorId === deletedDeviceId && t.companionId === deletedBotId) return false;
        if (survivingMemberThreadIds.includes(t.id)) return true;
        return filteredMembers.some(
          (member) => t.executorId === member.executorId && t.companionId === member.botId,
        );
      })
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);

    const primary = filteredMembers[0]!;
    const primaryRunner = runnerById.get(primary.executorId);
    const primaryThread =
      matchingThreads.find(
        (t) => t.executorId === primary.executorId && t.companionId === primary.botId,
      ) ??
      matchingThreads[0] ??
      null;
    const preservedCanonical =
      entry.canonicalThreadId && !entry.canonicalThreadId.startsWith(deletedPrefix)
        ? entry.canonicalThreadId
        : null;
    const nextCanonicalThreadId = preservedCanonical ?? primaryThread?.id ?? null;
    const nextCanonicalSessionId = preservedCanonical
      ? entry.canonicalSessionId
      : (primaryThread?.sessionId ?? null);
    const primaryThreads = matchingThreads.filter((t) => t.executorId === primary.executorId);
    const nextSessionIds =
      entry.executorId === primary.executorId
        ? entry.sessionIds
        : Array.from(new Set(primaryThreads.map((t) => t.sessionId)));
    const nextMemberThreadIds = Array.from(
      new Set([
        ...survivingMemberThreadIds,
        ...matchingThreads.map((t) => t.id),
      ]),
    );
    const primaryLabel = primaryRunner?.name || primaryThread?.executorName || primary.executorId;

    remaining.push({
      ...entry,
      executorId: primary.executorId,
      botId: primary.botId,
      executorName:
        filteredMembers.length > 1
          ? `${primaryLabel} (+${filteredMembers.length - 1})`
          : primaryLabel,
      executorOnline: primaryRunner?.online ?? primaryThread?.executorOnline ?? false,
      canonicalThreadId: nextCanonicalThreadId,
      canonicalSessionId: nextCanonicalSessionId,
      sessionIds: nextSessionIds,
      memberKeys: filteredMembers,
      memberThreadIds: nextMemberThreadIds,
      needsYou: matchingThreads.some((t) => t.needsYou),
      running: matchingThreads.some((t) => t.running),
      lastActivityAt: matchingThreads[0]?.updatedAt ?? entry.lastActivityAt,
    });
  }
  return remaining;
}
