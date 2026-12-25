/**
 * Buddy (Cindy Companion / Teammate) parsing, multi-device built-in Cindy collapsing,
 * session association, and default landing selection helpers.
 */
import {
  comparePartnerActiveTasks,
  type PartnerTaskStatus,
} from '@cindy/maker-shared/partner-workspace-tasks';
import {
  compareThreadsByRecency,
  getThreadRecencyTimestamp,
  isThreadAutoRunInBackground,
} from '../threadFilters';
import { makeThreadKey, parseThreadKey } from '../threadKey';
import type { BuddyProfile, BuddyReadMark, RunnerDevice, UnifiedThread } from '../types';
import { isTeammateTaskRole } from './threadAggregator/normalize';

export const LAST_BUDDY_STORAGE_KEY = 'nara_last_buddy_id';
export const BUILTIN_CINDY_BUDDY_ID = 'buddy:cindy';

export interface ParsedRemoteBot {
  botId: string;
  templateId: string | null;
  name: string;
  description: string | null;
  preview?: string | null;
  avatar: string | null;
  avatarColor: string | null;
  status: string;
  canonicalSessionId: string | null;
  sessionIds: string[];
  pinnedAt?: number | null;
  lastReplyAt?: number;
  lastReadAt?: number;
  activityAt?: number;
}

const TEAMMATES_COLLECTION_ID = 'teammates';
const REMOTE_BOT_STATUS_BY_LABEL: Readonly<Record<string, string>> = {
  Available: 'active',
  active: 'active',
  Paused: 'paused',
  paused: 'paused',
  Archived: 'archived',
  archived: 'archived',
  Deleting: 'deleting',
  deleting: 'deleting',
  'Needs attention': 'error',
  error: 'error',
};

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readStr(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readLocalizedFallback(value: unknown): string | null {
  const direct = readStr(value);
  if (direct) return direct;
  const rec = readRecord(value);
  return rec ? readStr(rec.fallback) : null;
}

function readPositiveTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function readPinnedAt(buddy: Pick<BuddyProfile, 'pinnedAt'>): number {
  return readPositiveTimestamp(buddy.pinnedAt) ?? 0;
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

    const pinnedAt = readPositiveTimestamp(obj.pinnedAt);
    const activityAt = readPositiveTimestamp(obj.activityAt) ?? 0;
    out.push({
      botId,
      templateId: readStr(obj.templateId),
      name: readStr(obj.name) ?? readStr(obj.displayName) ?? 'Buddy',
      description: readStr(obj.description),
      preview: readStr(obj.lastMessagePreview),
      lastReplyAt: readPositiveTimestamp(obj.lastReplyAt) ?? undefined,
      avatar: readStr(obj.avatar),
      avatarColor: readStr(obj.avatarColor),
      status,
      canonicalSessionId,
      sessionIds: [...sessionIds],
      pinnedAt,
      activityAt,
    });
  }
  return out;
}

export function parseTeammatesCollection(raw: unknown): ParsedRemoteBot[] | null {
  const response = readRecord(raw);
  if (!response || response.collectionId !== TEAMMATES_COLLECTION_ID || !Array.isArray(response.items)) {
    return null;
  }

  const out: ParsedRemoteBot[] = [];
  for (const rawItem of response.items) {
    const item = readRecord(rawItem);
    const ref = readRecord(item?.ref);
    const display = readRecord(item?.display);
    if (!item || !ref || !display) continue;
    if (ref.collectionId !== TEAMMATES_COLLECTION_ID || ref.kind !== 'bot') continue;
    const botId = readStr(ref.id);
    if (!botId) continue;

    const statusObj = readRecord(display.status);
    const rawStatusLabel = statusObj ? readLocalizedFallback(statusObj.label) : null;
    const status = (rawStatusLabel && REMOTE_BOT_STATUS_BY_LABEL[rawStatusLabel]) || 'active';
    if (status === 'archived' || status === 'deleted') continue;

    const avatarObj = readRecord(display.avatar);
    let canonicalSessionId: string | null = null;
    if (Array.isArray(item.links)) {
      for (const rawLink of item.links) {
        const link = readRecord(rawLink);
        const target = readRecord(link?.target);
        if (link?.rel === 'conversation' && target?.kind === 'session') {
          canonicalSessionId = readStr(target.sessionId);
          if (canonicalSessionId) break;
        }
      }
    }

    const pinnedAt =
      readPositiveTimestamp(display.pinnedAt) ?? (display.pinned === true ? 1 : null);
    const activityAt = readPositiveTimestamp(display.timestamp) ?? 0;
    const lastReadAt =
      display.lastReadAt === 0 ? 0 : readPositiveTimestamp(display.lastReadAt);

    out.push({
      botId,
      templateId: null,
      name: readLocalizedFallback(display.title) ?? 'Buddy',
      description: readLocalizedFallback(display.subtitle),
      preview: readLocalizedFallback(display.preview),
      lastReplyAt: readPositiveTimestamp(display.lastReplyAt) ?? undefined,
      ...(lastReadAt !== null ? { lastReadAt } : {}),
      avatar: avatarObj ? readStr(avatarObj.value) : null,
      avatarColor: avatarObj ? readStr(avatarObj.color) : null,
      status,
      canonicalSessionId,
      sessionIds: canonicalSessionId ? [canonicalSessionId] : [],
      pinnedAt,
      activityAt,
    });
  }
  return out;
}

/**
 * Collapses built-in `cindy-default` / `templateId === 'cindy'` instances across
 * multiple runners into a single `buddy:cindy` rail entry, picking the most
 * recently active online instance as primary while keeping all devices' threads accessible.
 */
export function supplementRemoteBotsWithLegacy(
  authoritative: readonly ParsedRemoteBot[],
  legacy: readonly ParsedRemoteBot[],
): ParsedRemoteBot[] {
  if (authoritative.length === 0 || legacy.length === 0) return [...authoritative];
  const legacyById = new Map(legacy.map((bot) => [bot.botId, bot]));
  return authoritative.map((bot) => {
    const extra = legacyById.get(bot.botId);
    if (!extra) return bot;
    const mergedSessionIds = new Set<string>(bot.sessionIds);
    for (const sid of extra.sessionIds) mergedSessionIds.add(sid);
    const canonicalSessionId = bot.canonicalSessionId ?? extra.canonicalSessionId;
    if (canonicalSessionId) mergedSessionIds.add(canonicalSessionId);
    return {
      ...bot,
      templateId: bot.templateId ?? extra.templateId,
      canonicalSessionId,
      sessionIds: [...mergedSessionIds],
    };
  });
}

export function isBuddyMainThread(
  buddy: Pick<BuddyProfile, 'canonicalThreadId' | 'canonicalThreadIds'>,
  threadId: string,
): boolean {
  return (
    threadId === buddy.canonicalThreadId ||
    (buddy.canonicalThreadIds?.includes(threadId) ?? false)
  );
}

export function findBuddyReadMark(
  buddies: readonly BuddyProfile[],
  threadId: string,
): BuddyReadMark | undefined {
  for (const buddy of buddies) {
    const mark = buddy.readMarks?.find((entry) => entry.threadId === threadId);
    if (mark) return mark;
  }
  return undefined;
}

export function comparePreferredBuddy(a: BuddyProfile, b: BuddyProfile): number {
  return (
    Number(b.executorOnline) - Number(a.executorOnline) ||
    b.lastActivityAt - a.lastActivityAt ||
    a.executorName.localeCompare(b.executorName, undefined, { sensitivity: 'base' }) ||
    a.id.localeCompare(b.id)
  );
}

function collectBuddyCanonicalSessionIds(
  bot: Pick<
    BuddyProfile,
    'canonicalSessionId' | 'canonicalThreadId' | 'canonicalThreadIds' | 'migratedCanonicalThreadIds'
  >,
): Set<string> {
  const ids = new Set<string>();
  if (bot.canonicalSessionId) ids.add(bot.canonicalSessionId);
  const threadIds = [
    ...(bot.canonicalThreadId ? [bot.canonicalThreadId] : []),
    ...(bot.canonicalThreadIds ?? []),
    ...(bot.migratedCanonicalThreadIds ?? []),
  ];
  for (const threadId of threadIds) {
    const sid = parseThreadKey(threadId)?.sessionId;
    if (sid) ids.add(sid);
  }
  return ids;
}

function compareMigratedCustomBuddy(a: BuddyProfile, b: BuddyProfile): number {
  return (
    Number(b.executorOnline) - Number(a.executorOnline) ||
    Number(Boolean(b.canonicalSessionId)) - Number(Boolean(a.canonicalSessionId)) ||
    comparePreferredBuddy(a, b)
  );
}

export function dedupeMigratedCustomBuddies(buddies: readonly BuddyProfile[]): BuddyProfile[] {
  const byBotId = new Map<string, BuddyProfile[]>();
  for (const bot of buddies) {
    if (!bot.botId) continue;
    const list = byBotId.get(bot.botId) ?? [];
    list.push(bot);
    byBotId.set(bot.botId, list);
  }

  let hasDuplicates = false;
  for (const list of byBotId.values()) {
    if (list.length > 1) {
      hasDuplicates = true;
      break;
    }
  }
  if (!hasDuplicates) return [...buddies];

  const winnerByBotId = new Map<string, BuddyProfile>();
  const droppedKeysByWinnerId = new Map<string, Map<string, { executorId: string; botId: string }>>();
  const droppedCanonicalThreadsByWinnerId = new Map<string, Set<string>>();
  const droppedThreadsByWinnerId = new Map<string, Set<string>>();
  const droppedNeedsYouWinnerIds = new Set<string>();

  for (const [botId, list] of byBotId) {
    if (list.length <= 1) continue;
    const ordered = [...list].sort(compareMigratedCustomBuddy);
    const winner = ordered[0]!;
    winnerByBotId.set(botId, winner);

    const winnerKey = makeBuddyKey(winner.executorId, winner.botId);
    const winnerSessionIds = new Set<string>(collectBuddyCanonicalSessionIds(winner));
    for (const sid of winner.sessionIds) winnerSessionIds.add(sid);
    for (const tid of winner.memberThreadIds ?? []) {
      const sid = parseThreadKey(tid)?.sessionId;
      if (sid) winnerSessionIds.add(sid);
    }

    const collectedKeys = new Map<string, { executorId: string; botId: string }>();
    const collectedCanonicalThreads = new Set<string>();
    const preservedThreads = new Set<string>();

    for (const dropped of ordered.slice(1)) {
      for (const member of [
        ...(dropped.memberKeys ?? [{ executorId: dropped.executorId, botId: dropped.botId }]),
        ...(dropped.migratedMemberKeys ?? []),
      ]) {
        const mKey = makeBuddyKey(member.executorId, member.botId);
        if (mKey !== winnerKey) collectedKeys.set(mKey, member);
      }

      for (const canonicalTid of [
        ...(dropped.canonicalThreadId ? [dropped.canonicalThreadId] : []),
        ...(dropped.canonicalThreadIds ?? []),
        ...(dropped.migratedCanonicalThreadIds ?? []),
      ]) {
        if (canonicalTid !== winner.canonicalThreadId) {
          collectedCanonicalThreads.add(canonicalTid);
        }
      }

      const droppedCanonicalSessions = collectBuddyCanonicalSessionIds(dropped);
      const candidateThreadIds = new Set<string>(dropped.memberThreadIds ?? []);
      for (const sid of dropped.sessionIds) {
        candidateThreadIds.add(makeThreadKey(dropped.executorId, sid));
      }
      let addedOldHostOnly = false;
      for (const threadId of candidateThreadIds) {
        const sid = parseThreadKey(threadId)?.sessionId;
        if (sid && !droppedCanonicalSessions.has(sid) && !winnerSessionIds.has(sid)) {
          preservedThreads.add(threadId);
          addedOldHostOnly = true;
        }
      }
      const hasRetainedAttention =
        dropped.needsYou &&
        (dropped.hasNonCanonicalAttention === true ||
          (dropped.hasNonCanonicalAttention === undefined && addedOldHostOnly));
      if (hasRetainedAttention) {
        droppedNeedsYouWinnerIds.add(winner.id);
      }
    }

    if (collectedKeys.size > 0) droppedKeysByWinnerId.set(winner.id, collectedKeys);
    if (collectedCanonicalThreads.size > 0) {
      droppedCanonicalThreadsByWinnerId.set(winner.id, collectedCanonicalThreads);
    }
    if (preservedThreads.size > 0) droppedThreadsByWinnerId.set(winner.id, preservedThreads);
  }

  const kept: BuddyProfile[] = [];
  for (const bot of buddies) {
    const winner = winnerByBotId.get(bot.botId);
    if (winner && winner !== bot) continue;
    kept.push(bot);
  }

  return kept.map((bot) => {
    const extra = droppedKeysByWinnerId.get(bot.id);
    const extraCanonicalThreads = droppedCanonicalThreadsByWinnerId.get(bot.id);
    const extraThreads = droppedThreadsByWinnerId.get(bot.id);
    const inheritsNeedsYou = droppedNeedsYouWinnerIds.has(bot.id) && !bot.needsYou;
    if (
      (!extra || extra.size === 0) &&
      (!extraCanonicalThreads || extraCanonicalThreads.size === 0) &&
      (!extraThreads || extraThreads.size === 0) &&
      !inheritsNeedsYou
    ) {
      return bot;
    }
    const merged = new Map<string, { executorId: string; botId: string }>();
    const ownKey = makeBuddyKey(bot.executorId, bot.botId);
    for (const member of [...(bot.migratedMemberKeys ?? []), ...(extra?.values() ?? [])]) {
      const mKey = makeBuddyKey(member.executorId, member.botId);
      if (mKey !== ownKey) merged.set(mKey, member);
    }
    const nextMigratedCanonicalThreadIds =
      extraCanonicalThreads && extraCanonicalThreads.size > 0
        ? [
            ...new Set([
              ...(bot.migratedCanonicalThreadIds ?? []),
              ...extraCanonicalThreads,
            ]),
          ].filter((tid) => tid !== bot.canonicalThreadId)
        : bot.migratedCanonicalThreadIds;
    const nextMemberThreadIds =
      extraThreads && extraThreads.size > 0
        ? [
            ...new Set([
              ...(bot.memberThreadIds ?? bot.sessionIds.map((sid) => makeThreadKey(bot.executorId, sid))),
              ...extraThreads,
            ]),
          ]
        : bot.memberThreadIds;
    return {
      ...bot,
      ...(merged.size > 0 ? { migratedMemberKeys: [...merged.values()] } : {}),
      ...(nextMigratedCanonicalThreadIds && nextMigratedCanonicalThreadIds.length > 0
        ? { migratedCanonicalThreadIds: nextMigratedCanonicalThreadIds }
        : {}),
      ...(nextMemberThreadIds ? { memberThreadIds: nextMemberThreadIds } : {}),
      ...(inheritsNeedsYou ? { needsYou: true } : {}),
    };
  });
}

export function pickBuddyForCanonicalSession(
  buddies: readonly BuddyProfile[],
  sessionId: string,
  preferredExecutorId?: string | null,
): BuddyProfile | undefined {
  const matching = buddies.filter((b) => b.canonicalSessionId === sessionId);
  if (matching.length === 0) return undefined;
  if (preferredExecutorId) {
    const preferredOnline = matching.find(
      (b) => b.executorId === preferredExecutorId && b.executorOnline,
    );
    if (preferredOnline) return preferredOnline;
  }
  return [...matching].sort(comparePreferredBuddy)[0];
}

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

  const dedupedCustomBuddies = dedupeMigratedCustomBuddies(customBuddies);

  if (builtinCindys.length === 0) {
    return sortBuddiesByActivity(dedupedCustomBuddies);
  }

  const ordered = [...builtinCindys].sort(comparePreferredBuddy);
  const primary = ordered[0]!;

  const memberKeys: Array<{ executorId: string; botId: string }> = [];
  const memberThreadIds = new Set<string>();
  const canonicalThreadIds = new Set<string>();
  const sessionIds = new Set<string>();
  const readMarks = ordered.flatMap((item) => item.readMarks ?? []);
  let lastActivityAt = primary.lastActivityAt;
  let lastReplyAt = 0;
  let pinnedAt = readPinnedAt(primary);
  let running = false;
  let needsYou = false;
  let anyOnline = false;

  for (const item of ordered) {
    memberKeys.push({ executorId: item.executorId, botId: item.botId });
    for (const sid of item.sessionIds) {
      sessionIds.add(sid);
      memberThreadIds.add(`${item.executorId}::${sid}`);
    }
    if (item.canonicalThreadId) {
      memberThreadIds.add(item.canonicalThreadId);
      canonicalThreadIds.add(item.canonicalThreadId);
    }
    for (const cid of item.canonicalThreadIds ?? []) {
      canonicalThreadIds.add(cid);
    }
    lastReplyAt = Math.max(lastReplyAt, item.lastReplyAt ?? 0);
    if (item.lastActivityAt > lastActivityAt) lastActivityAt = item.lastActivityAt;
    const itemPinnedAt = readPinnedAt(item);
    if (itemPinnedAt > pinnedAt) pinnedAt = itemPinnedAt;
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
    ...(canonicalThreadIds.size > 0 ? { canonicalThreadIds: [...canonicalThreadIds] } : {}),
    sessionIds: [...sessionIds],
    memberThreadIds: [...memberThreadIds],
    ...(pinnedAt > 0 ? { pinnedAt } : {}),
    lastActivityAt,
    lastReplyAt: lastReplyAt || undefined,
    ...(readMarks.length > 0 ? { readMarks } : {}),
    running,
    needsYou,
  };

  return sortBuddiesByActivity([mergedCindy, ...dedupedCustomBuddies]);
}

export function sortBuddiesByActivity(buddies: readonly BuddyProfile[]): BuddyProfile[] {
  return [...buddies].sort((a, b) => {
    const aPinnedAt = readPinnedAt(a);
    const bPinnedAt = readPinnedAt(b);
    return (
      Number(bPinnedAt > 0) - Number(aPinnedAt > 0) ||
      bPinnedAt - aPinnedAt ||
      b.lastActivityAt - a.lastActivityAt ||
      Number(b.executorOnline) - Number(a.executorOnline) ||
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) ||
      a.id.localeCompare(b.id)
    );
  });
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
function toPartnerActiveTaskSortItem(thread: UnifiedThread) {
  const status: PartnerTaskStatus = thread.needsYou
    ? 'awaiting'
    : thread.running && !isThreadAutoRunInBackground(thread)
      ? 'running'
      : null;
  return {
    status,
    unreadDone: Boolean(thread.unreadAttention && !thread.running && !thread.needsYou),
    activityAtMs: getThreadRecencyTimestamp(thread),
  };
}

export function sortBuddyThreads(
  threads: readonly UnifiedThread[],
  canonicalThreadId: string | null,
): UnifiedThread[] {
  return [...threads].sort((a, b) => {
    const aCanonical = a.id === canonicalThreadId ? 1 : 0;
    const bCanonical = b.id === canonicalThreadId ? 1 : 0;
    if (aCanonical !== bCanonical) return bCanonical - aCanonical;
    const aActive = a.status === 'active' ? 1 : 0;
    const bActive = b.status === 'active' ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    if (aActive === 1) {
      const rankDiff = comparePartnerActiveTasks(
        toPartnerActiveTaskSortItem(a),
        toPartnerActiveTaskSortItem(b),
      );
      if (rankDiff !== 0) return rankDiff;
    }
    return compareThreadsByRecency(a, b);
  });
}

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

  return sortBuddyThreads(
    threads.filter((t) => {
      if (isTeammateTaskRole(t.companionRole)) return false;
      if (memberThreadSet.has(t.id)) return true;
      return memberPairs.some(
        (m) => t.executorId === m.executorId && t.companionId === m.botId,
      );
    }),
    buddy.canonicalThreadId,
  );
}

export function listAttentionThreadsForBuddy(
  threads: readonly UnifiedThread[],
  buddy: BuddyProfile,
): UnifiedThread[] {
  const memberPairs = buddy.memberKeys ?? [{ executorId: buddy.executorId, botId: buddy.botId }];
  const migratedPairs = buddy.migratedMemberKeys ?? [];
  const memberThreadSet = new Set(buddy.memberThreadIds ?? []);
  if (buddy.canonicalThreadId) memberThreadSet.add(buddy.canonicalThreadId);
  for (const sid of buddy.sessionIds) {
    memberThreadSet.add(`${buddy.executorId}::${sid}`);
  }

  return threads.filter((t) => {
    const isTaskRole = isTeammateTaskRole(t.companionRole);
    if (isTaskRole && (!t.isBuddyThread || t.status !== 'active')) {
      return false;
    }
    if (memberThreadSet.has(t.id)) return true;
    if (
      memberPairs.some(
        (m) => t.executorId === m.executorId && t.companionId === m.botId,
      )
    ) {
      return true;
    }
    return (
      isTaskRole &&
      migratedPairs.some(
        (m) => t.executorId === m.executorId && t.companionId === m.botId,
      )
    );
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
  removedThread?: UnifiedThread | null,
): {
  changed: boolean;
  buddies: BuddyProfile[];
  badgeUpdates: Array<{ key: string; needsAttention: boolean }>;
} {
  let changed = false;
  const badgeUpdates: Array<{ key: string; needsAttention: boolean }> = [];
  const targetThread =
    removedThread ?? activeThreads.find((t) => t.id === removedThreadKey) ?? null;
  const nextBuddies = buddies.map((b) => {
    const matchedMembers = listAttentionThreadsForBuddy(activeThreads, b);
    const memberPairs = b.memberKeys ?? [{ executorId: b.executorId, botId: b.botId }];
    const migratedPairs = b.migratedMemberKeys ?? [];
    const touchesCanonical = b.canonicalThreadId === removedThreadKey;
    const touchesMemberList = b.memberThreadIds?.includes(removedThreadKey) ?? false;
    const touchesSessionIds = b.sessionIds.some(
      (sid) => `${b.executorId}::${sid}` === removedThreadKey,
    );
    const touchesMatched = matchedMembers.some((t) => t.id === removedThreadKey);
    const touchesRemovedBuddyThread =
      targetThread != null &&
      targetThread.isBuddyThread === true &&
      (memberPairs.some(
        (m) => targetThread.executorId === m.executorId && targetThread.companionId === m.botId,
      ) ||
        (isTeammateTaskRole(targetThread.companionRole) &&
          migratedPairs.some(
            (m) => targetThread.executorId === m.executorId && targetThread.companionId === m.botId,
          )));
    if (
      !touchesCanonical &&
      !touchesMemberList &&
      !touchesSessionIds &&
      !touchesMatched &&
      !touchesRemovedBuddyThread
    ) {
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
    const remainingHasNonCanonicalAttention =
      activeThreads.length > 0
        ? remainingActiveMembers.some((t) => t.needsYou && t.id !== nextCanonical)
        : remainingNeedsYou && Boolean(b.hasNonCanonicalAttention);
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
      hasNonCanonicalAttention: remainingHasNonCanonicalAttention,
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
    const survivingCanonicalThreadIds = entry.canonicalThreadIds?.filter(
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
      ...(survivingCanonicalThreadIds && survivingCanonicalThreadIds.length > 0
        ? { canonicalThreadIds: survivingCanonicalThreadIds }
        : { canonicalThreadIds: undefined }),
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
