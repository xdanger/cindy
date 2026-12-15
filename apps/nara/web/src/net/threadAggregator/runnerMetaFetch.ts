import {
  REMOTE_RESOURCE_LIST_CHANNEL,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  type RemoteCollectionListRequest,
} from '@cindy/device-link';
import type { RunnerDevice } from '../../types';
import {
  makeBuddyKey,
  parseRemoteBots,
  parseTeammatesCollection,
  supplementRemoteBotsWithLegacy,
} from '../buddies';
import {
  isDeviceMissingChannelError,
  isExplicitUnsupportedChannelError,
  isUnsupportedChannelError,
} from '../channelErrors';
import {
  extractRecentWorkdirPaths,
  parseHostProjectAliases,
  toProjectAliasMap,
} from '../projectNaming';
import {
  BUDDY_SESSION_BATCH_SIZE,
  META_CACHE_TTL_MS,
  computeBackoffDelayMs,
  unwrapArray,
} from './normalize';
import type { ParsedProjectAliases, ThreadAggregatorContext } from './types';

export async function fetchRunnerAliases(
  ctx: ThreadAggregatorContext,
  runner: RunnerDevice,
  skipMeta: boolean,
  effectiveForce: boolean,
  startGen: number,
): Promise<{ aliases: ParsedProjectAliases; fetchOk: boolean; transientError: boolean }> {
  const platform = runner.platform || 'darwin';
  const fallbackCached =
    ctx.runnerAliasesCache.get(runner.deviceId) ?? parseHostProjectAliases(null, platform);
  if (skipMeta) {
    const sharedPeek = ctx.options?.peekProjectAliases?.(runner.deviceId);
    if (sharedPeek) {
      const parsed = toProjectAliasMap(sharedPeek, platform);
      ctx.runnerAliasesCache.set(runner.deviceId, parsed);
      return { aliases: parsed, fetchOk: false, transientError: false };
    }
    return { aliases: fallbackCached, fetchOk: false, transientError: false };
  }
  if (ctx.options?.readProjectAliases) {
    const shared = await ctx.options.readProjectAliases(runner.deviceId, {
      force: effectiveForce,
      platform,
    });
    if (ctx.generation !== startGen) {
      return { aliases: fallbackCached, fetchOk: false, transientError: false };
    }
    if (shared.ok && shared.snapshot) {
      const parsed = toProjectAliasMap(shared.snapshot, platform);
      ctx.runnerAliasesCache.set(runner.deviceId, parsed);
      return { aliases: parsed, fetchOk: true, transientError: false };
    }
    const fallbackShared =
      shared.snapshot ?? ctx.options.peekProjectAliases?.(runner.deviceId) ?? null;
    if (fallbackShared) {
      const parsed = toProjectAliasMap(fallbackShared, platform);
      ctx.runnerAliasesCache.set(runner.deviceId, parsed);
      return { aliases: parsed, fetchOk: false, transientError: true };
    }
    return { aliases: fallbackCached, fetchOk: false, transientError: true };
  }
  try {
    const res = await ctx.controller.invoke(
      runner.deviceId,
      'sidebar-settings:get-project-aliases',
      [],
    );
    if (ctx.generation !== startGen) {
      return { aliases: fallbackCached, fetchOk: false, transientError: false };
    }
    const parsed = parseHostProjectAliases(res, platform);
    ctx.runnerAliasesCache.set(runner.deviceId, parsed);
    return { aliases: parsed, fetchOk: true, transientError: false };
  } catch (err) {
    if (ctx.generation !== startGen) {
      return { aliases: fallbackCached, fetchOk: false, transientError: false };
    }
    if (isUnsupportedChannelError(err)) {
      try {
        const legacy = await ctx.controller.invoke(
          runner.deviceId,
          'local-db:project-aliases:list',
          [],
        );
        if (ctx.generation !== startGen) {
          return { aliases: fallbackCached, fetchOk: false, transientError: false };
        }
        const parsed = parseHostProjectAliases(legacy, platform);
        ctx.runnerAliasesCache.set(runner.deviceId, parsed);
        return { aliases: parsed, fetchOk: true, transientError: false };
      } catch (legacyErr) {
        return {
          aliases: fallbackCached,
          fetchOk: false,
          transientError: !isUnsupportedChannelError(legacyErr),
        };
      }
    }
    return { aliases: fallbackCached, fetchOk: false, transientError: true };
  }
}

export async function fetchRunnerRecentWorkdirs(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  skipMeta: boolean,
  startGen: number,
): Promise<{ dirs: string[]; fetchOk: boolean; transientError: boolean }> {
  const fallbackCached = ctx.runnerRecentWorkdirsCache.get(deviceId) ?? [];
  if (skipMeta) {
    return { dirs: fallbackCached, fetchOk: false, transientError: false };
  }
  try {
    const res = await ctx.controller.invoke(deviceId, 'local-db:recent-workdirs:list', []);
    if (ctx.generation !== startGen) {
      return { dirs: fallbackCached, fetchOk: false, transientError: false };
    }
    const dirs = extractRecentWorkdirPaths(res);
    ctx.runnerRecentWorkdirsCache.set(deviceId, dirs);
    return { dirs, fetchOk: true, transientError: false };
  } catch (err) {
    return {
      dirs: fallbackCached,
      fetchOk: false,
      transientError: !isUnsupportedChannelError(err),
    };
  }
}

const TEAMMATES_LIST_LIMIT = 200;
const MAX_TEAMMATES_PAGES = 20;

const TEAMMATES_LIST_REQUEST: RemoteCollectionListRequest = {
  client: {
    protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION,
    primitives: ['status', 'session-link'],
  },
  collectionId: 'teammates',
  limit: TEAMMATES_LIST_LIMIT,
};

function readTeammatesPageMeta(raw: unknown): { rawItemCount: number; nextCursor: string | null } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { rawItemCount: 0, nextCursor: null };
  }
  const record = raw as Record<string, unknown>;
  const rawItemCount = Array.isArray(record.items) ? record.items.length : 0;
  const nextCursor =
    typeof record.nextCursor === 'string' && record.nextCursor.trim().length > 0
      ? record.nextCursor.trim()
      : null;
  return { rawItemCount, nextCursor };
}

const MISSING_TEAMMATES_COLLECTION_RE =
  /remote resource collection\s+['"]?teammates['"]?\s+does not exist/i;

function isTeammatesCollectionFallbackError(error: unknown): boolean {
  if (
    isDeviceMissingChannelError(error) ||
    isUnsupportedChannelError(error) ||
    isExplicitUnsupportedChannelError(error)
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  return MISSING_TEAMMATES_COLLECTION_RE.test(message);
}

function retainCachedPersonalSessions(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  bots: ReturnType<typeof parseRemoteBots>,
): ReturnType<typeof parseRemoteBots> {
  return bots.map((bot) => {
    const cached = ctx.buddyCache.get(makeBuddyKey(deviceId, bot.botId));
    if (!cached) return bot;
    const sessionIds = new Set<string>(bot.sessionIds);
    for (const sid of cached.sessionIds) sessionIds.add(sid);
    return {
      ...bot,
      templateId: bot.templateId ?? cached.templateId ?? null,
      sessionIds: [...sessionIds],
    };
  });
}

export async function fetchRunnerBots(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  skipMeta: boolean,
): Promise<{
  ok: boolean;
  complete: boolean;
  bots: ReturnType<typeof parseRemoteBots>;
  transientError: boolean;
}> {
  if (skipMeta) {
    return { ok: false, complete: false, bots: [], transientError: false };
  }
  try {
    const firstRes = await ctx.controller.invoke(deviceId, REMOTE_RESOURCE_LIST_CHANNEL, [
      TEAMMATES_LIST_REQUEST,
    ]);
    const firstParsed = parseTeammatesCollection(firstRes);
    if (firstParsed !== null) {
      const botsById = new Map(firstParsed.map((bot) => [bot.botId, bot]));
      let { rawItemCount: lastRawItemCount, nextCursor } = readTeammatesPageMeta(firstRes);
      let paginationComplete = true;
      const seenCursors = new Set<string>();
      let pageCount = 1;
      while (nextCursor) {
        if (pageCount >= MAX_TEAMMATES_PAGES || seenCursors.has(nextCursor)) {
          paginationComplete = false;
          break;
        }
        seenCursors.add(nextCursor);
        const pageRes = await ctx.controller.invoke(deviceId, REMOTE_RESOURCE_LIST_CHANNEL, [
          { ...TEAMMATES_LIST_REQUEST, cursor: nextCursor },
        ]);
        const pageParsed = parseTeammatesCollection(pageRes);
        if (pageParsed === null) {
          paginationComplete = false;
          break;
        }
        for (const bot of pageParsed) {
          if (!botsById.has(bot.botId)) botsById.set(bot.botId, bot);
        }
        const meta = readTeammatesPageMeta(pageRes);
        lastRawItemCount = meta.rawItemCount;
        nextCursor = meta.nextCursor;
        pageCount += 1;
      }

      const parsed = [...botsById.values()];
      let complete =
        paginationComplete && nextCursor === null && lastRawItemCount < TEAMMATES_LIST_LIMIT;
      if (parsed.length === 0) {
        return { ok: true, complete, bots: parsed, transientError: false };
      }
      try {
        const legacyRes = await ctx.controller.invoke(deviceId, 'local-db:bots:list', []);
        const legacyBots = parseRemoteBots(legacyRes);
        if (!complete && paginationComplete && nextCursor === null && legacyBots.length <= parsed.length) {
          complete = true;
        }
        return {
          ok: true,
          complete,
          bots: supplementRemoteBotsWithLegacy(parsed, legacyBots),
          transientError: false,
        };
      } catch (legacyErr) {
        const unsupported =
          isDeviceMissingChannelError(legacyErr) ||
          isUnsupportedChannelError(legacyErr) ||
          isExplicitUnsupportedChannelError(legacyErr);
        return {
          ok: true,
          complete,
          bots: retainCachedPersonalSessions(ctx, deviceId, parsed),
          transientError: !unsupported,
        };
      }
    }
  } catch (err) {
    if (!isTeammatesCollectionFallbackError(err)) {
      return { ok: false, complete: false, bots: [], transientError: true };
    }
  }
  try {
    const res = await ctx.controller.invoke(deviceId, 'local-db:bots:list', []);
    return { ok: true, complete: true, bots: parseRemoteBots(res), transientError: false };
  } catch (err) {
    return {
      ok: false,
      complete: false,
      bots: [],
      transientError: !isUnsupportedChannelError(err),
    };
  }
}

export async function fetchBuddySessionBatches(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  sessionIds: readonly string[],
): Promise<{ ok: boolean; rows: Record<string, unknown>[] }> {
  if (sessionIds.length === 0) return { ok: true, rows: [] };
  const chunks: string[][] = [];
  for (let i = 0; i < sessionIds.length; i += BUDDY_SESSION_BATCH_SIZE) {
    chunks.push(sessionIds.slice(i, i + BUDDY_SESSION_BATCH_SIZE));
  }
  const batchResults = await Promise.all(
    chunks.map((chunk) =>
      ctx.controller
        .invoke(deviceId, 'local-db:sessions:get-many', [chunk])
        .then((res) => ({ ok: true as const, rows: unwrapArray(res) }))
        .catch(() => ({ ok: false as const, rows: [] as Record<string, unknown>[] })),
    ),
  );
  const rows: Record<string, unknown>[] = [];
  for (const batch of batchResults) rows.push(...batch.rows);
  return { ok: batchResults.every((r) => r.ok), rows };
}

export function updateRunnerMetaFreshness(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  params: {
    skipMeta: boolean;
    metaVersionBeforeFetch: number;
    metaTransientError: boolean;
    buddySessionHydrationFailed: boolean;
  },
): void {
  if (!params.skipMeta) {
    const invalidatedDuringFetch =
      (ctx.runnerMetaVersion.get(deviceId) ?? 0) !== params.metaVersionBeforeFetch;
    if (invalidatedDuringFetch) {
      ctx.runnerMetaFreshUntil.delete(deviceId);
    } else if (params.metaTransientError) {
      ctx.runnerMetaFreshUntil.delete(deviceId);
      const prevMetaFailures = ctx.runnerMetaBackoff.get(deviceId)?.failures ?? 0;
      const failures = prevMetaFailures + 1;
      ctx.runnerMetaBackoff.set(deviceId, {
        failures,
        nextRetryAt: ctx.nowFn() + computeBackoffDelayMs(failures),
      });
    } else {
      ctx.runnerMetaBackoff.delete(deviceId);
      if (params.buddySessionHydrationFailed) {
        ctx.runnerMetaFreshUntil.delete(deviceId);
      } else {
        ctx.runnerMetaFreshUntil.set(deviceId, ctx.nowFn() + META_CACHE_TTL_MS);
      }
    }
  } else if (params.buddySessionHydrationFailed) {
    ctx.runnerMetaFreshUntil.delete(deviceId);
  }
}
