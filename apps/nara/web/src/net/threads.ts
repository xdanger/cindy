/**
 * Browser-side thread aggregator: syncs threads from either a selected Cindy device
 * or all online remote-control-enabled devices into one flat, sorted list.
 */
import type { Topic } from '@cindy/device-link';
import type {
  BuddyProfile,
  RunnerDevice,
  RunnerSyncError,
  ThreadWaitingOn,
  ThreadsResponse,
  UnifiedThread,
} from '../types';
import {
  makeBuddyKey,
  mergeBuddiesAcrossRunners,
  parseRemoteBots,
} from './buddies';
import {
  buildHostProjectKey,
  collapseWorktreeDir,
  extractProjectBasename,
  extractRecentWorkdirPaths,
  parseHostProjectAliases,
  projectComparisonKey,
  resolveRunnerProjectNames,
} from './projectNaming';

export { collapseWorktreeDir, extractProjectBasename as extractProjectName };

export interface ThreadControllerPort {
  listDevices(): Promise<RunnerDevice[]>;
  ensureLink(deviceId: string): Promise<unknown>;
  subscribe(deviceId: string, topics: Topic[]): Promise<void>;
  invoke<T = unknown>(deviceId: string, channel: string, args?: unknown[]): Promise<T>;
}

export function makeThreadKey(executorId: string, sessionId: string): string {
  return `${executorId}::${sessionId}`;
}

export function parseThreadKey(threadKey: string): { executorId: string; sessionId: string } | null {
  const idx = threadKey.indexOf('::');
  if (idx <= 0 || idx === threadKey.length - 2) return null;
  return {
    executorId: threadKey.slice(0, idx),
    sessionId: threadKey.slice(idx + 2),
  };
}

function asTimestamp(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) return num;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function extractPreview(row: Record<string, unknown>): string | null {
  const candidates = [
    row.lastAssistantMessagePreview,
    row.lastMessagePreview,
    row.preview,
    row.summary,
    row.subtitle,
    row.lastMessageText,
  ];
  for (const item of candidates) {
    if (typeof item === 'string') {
      const cleaned = item.replace(/\s+/g, ' ').trim();
      if (cleaned) return cleaned.slice(0, 140);
    }
  }
  return null;
}

function resolveWaitingOn(row: Record<string, unknown>, needsYou: boolean): ThreadWaitingOn {
  if (needsYou) return 'user';
  const source = typeof row.source === 'string' ? row.source.toLowerCase() : '';
  const companion =
    row.companion && typeof row.companion === 'object'
      ? (row.companion as Record<string, unknown>)
      : null;
  const snoozedUntil = asTimestamp(row.snoozedUntil, 0);
  if (
    source === 'schedule' ||
    source === 'routine' ||
    Boolean(companion?.routineId) ||
    snoozedUntil > Date.now()
  ) {
    return 'schedule';
  }
  return 'none';
}

function unwrapArray(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    return value.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const inner = obj.sessions ?? obj.items ?? obj.data;
    if (Array.isArray(inner)) {
      return inner.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
    }
  }
  return [];
}

export function sortUnifiedThreads(threads: UnifiedThread[]): UnifiedThread[] {
  return [...threads].sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      b.updatedAt - a.updatedAt ||
      b.createdAt - a.createdAt ||
      a.id.localeCompare(b.id),
  );
}

const RUNNER_BACKOFF_BASE_MS = 15_000;
const RUNNER_BACKOFF_MAX_MS = 120_000;
const META_CACHE_TTL_MS = 120_000;

interface RunnerBackoffEntry {
  failures: number;
  nextRetryAt: number;
  lastError: string;
}

interface RunnerMetaBackoffEntry {
  failures: number;
  nextRetryAt: number;
}

function isUnsupportedChannelError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /CHANNEL_NOT_ALLOWED|No handler|not supported|unsupported|not allowed|unknown channel/i.test(msg);
}

function isLocalControllerNotReadyError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /not connected to relay|远控客户端尚未启动|controller not started|relay not connected/i.test(msg);
}

export class BrowserThreadAggregator {
  private readonly cache = new Map<string, UnifiedThread>();
  private readonly buddyCache = new Map<string, BuddyProfile>();
  private readonly liveInteractions = new Map<string, Set<string>>();
  private readonly runnerBackoff = new Map<string, RunnerBackoffEntry>();
  private readonly runnerMetaBackoff = new Map<string, RunnerMetaBackoffEntry>();
  private readonly runnerMetaFreshUntil = new Map<string, number>();
  private readonly runnerMetaVersion = new Map<string, number>();
  private readonly lastConnectable = new Map<string, boolean>();
  private readonly runnerAliasesCache = new Map<string, ReturnType<typeof parseHostProjectAliases>>();
  private readonly runnerRecentWorkdirsCache = new Map<string, string[]>();

  constructor(
    private readonly controller: ThreadControllerPort,
    private readonly nowFn: () => number = () => Date.now(),
  ) {}

  private invalidateRunnerMeta(deviceId: string): void {
    this.runnerMetaVersion.set(deviceId, (this.runnerMetaVersion.get(deviceId) ?? 0) + 1);
    this.runnerMetaFreshUntil.delete(deviceId);
    this.runnerMetaBackoff.delete(deviceId);
  }

  clear(): void {
    this.cache.clear();
    this.buddyCache.clear();
    this.liveInteractions.clear();
    this.runnerBackoff.clear();
    this.runnerMetaBackoff.clear();
    this.runnerMetaFreshUntil.clear();
    this.runnerMetaVersion.clear();
    this.lastConnectable.clear();
    this.runnerAliasesCache.clear();
    this.runnerRecentWorkdirsCache.clear();
  }

  applyRemotePush(deviceId: string, channel: string, payload: unknown): boolean {
    const isTeammateResourceChanged =
      channel === 'maker:remote-resources:changed' &&
      Boolean(
        payload &&
          typeof payload === 'object' &&
          (payload as Record<string, unknown>).collectionId === 'teammates',
      );
    if (
      isTeammateResourceChanged ||
      channel === 'local-db:project-aliases:changed' ||
      channel === 'local-db:recent-workdirs:changed' ||
      channel === 'sidebar-settings:project-aliases-changed' ||
      channel.startsWith('local-db:bots:')
    ) {
      this.invalidateRunnerMeta(deviceId);
      return true;
    }

    if (!payload || typeof payload !== 'object') return false;
    const p = payload as Record<string, unknown>;
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId : null;

    if (channel === 'local-db:sessions:activity' && sessionId) {
      const key = makeThreadKey(deviceId, sessionId);
      const thread = this.cache.get(key);
      if (!thread) return false;
      const phase = typeof p.phase === 'string' ? p.phase : '';
      const needsInteraction =
        phase === 'needs-interaction' ||
        Boolean(p.attention) ||
        phase === 'waiting_approval' ||
        phase === 'waiting_input' ||
        phase === 'needs_input';
      thread.running = phase === 'running';
      if (needsInteraction) {
        thread.needsYou = true;
        thread.waitingOn = 'user';
        thread.pendingInteractionCount = Math.max(1, thread.pendingInteractionCount);
      } else if (phase === 'running' || phase === 'completed' || phase === 'error') {
        const liveCount = this.liveInteractions.get(key)?.size ?? 0;
        thread.pendingInteractionCount = liveCount;
        thread.needsYou = liveCount > 0;
        if (!thread.needsYou && thread.waitingOn === 'user') {
          thread.waitingOn = 'none';
        }
      }
      thread.updatedAt = Math.max(thread.updatedAt, Date.now());
      return true;
    }

    if (channel === 'maker:interaction-request' && sessionId) {
      const req = p.request && typeof p.request === 'object' ? (p.request as Record<string, unknown>) : null;
      const reqId = typeof req?.requestId === 'string' ? req.requestId : null;
      const key = makeThreadKey(deviceId, sessionId);
      if (reqId) {
        let set = this.liveInteractions.get(key);
        if (!set) {
          set = new Set();
          this.liveInteractions.set(key, set);
        }
        set.add(reqId);
      }
      const thread = this.cache.get(key);
      if (thread) {
        thread.pendingInteractionCount = Math.max(1, this.liveInteractions.get(key)?.size ?? 1);
        thread.needsYou = true;
        thread.waitingOn = 'user';
        return true;
      }
      return false;
    }

    if (channel === 'maker:interaction-dismissed') {
      const reqId = typeof p.requestId === 'string' ? p.requestId : null;
      if (!reqId) return false;
      let changed = false;
      for (const [key, set] of this.liveInteractions.entries()) {
        if (set.delete(reqId)) {
          const thread = this.cache.get(key);
          if (thread) {
            thread.pendingInteractionCount = set.size;
            thread.needsYou = set.size > 0;
            if (!thread.needsYou && thread.waitingOn === 'user') {
              thread.waitingOn = 'none';
            }
            changed = true;
          }
        }
      }
      return changed;
    }

    if (channel === 'local-db:messages:created' && sessionId) {
      const key = makeThreadKey(deviceId, sessionId);
      const thread = this.cache.get(key);
      const msg = p.message && typeof p.message === 'object' ? (p.message as Record<string, unknown>) : null;
      if (thread && msg) {
        thread.updatedAt = Math.max(thread.updatedAt, asTimestamp(msg.createdAt, Date.now()));
        if (typeof msg.content === 'string') {
          const cleaned = msg.content.replace(/\s+/g, ' ').trim();
          if (cleaned && !cleaned.startsWith('{') && !cleaned.startsWith('[')) {
            thread.preview = cleaned.slice(0, 140);
          }
        }
        return true;
      }
    }

    return false;
  }

  markExecutorOnline(deviceId: string, online: boolean, opts?: { becameConnectable?: boolean }): void {
    const prevOnline = this.lastConnectable.get(deviceId);
    this.lastConnectable.set(deviceId, online);
    // Only clear backoff when a runner goes offline or genuinely transitions from
    // unreachable -> connectable. Busy-only presence updates must preserve active cooldowns.
    if (!online || opts?.becameConnectable === true || (prevOnline === false && online)) {
      this.runnerBackoff.delete(deviceId);
      this.invalidateRunnerMeta(deviceId);
    }
    for (const thread of this.cache.values()) {
      if (thread.executorId === deviceId) {
        thread.executorOnline = online;
        if (!online) thread.running = false;
      }
    }
    for (const buddy of this.buddyCache.values()) {
      if (buddy.executorId === deviceId) {
        buddy.executorOnline = online;
        if (!online) buddy.running = false;
      }
    }
  }

  getCachedThread(threadId: string): UnifiedThread | undefined {
    return this.cache.get(threadId);
  }

  getCachedSnapshot(status: 'active' | 'archived' = 'active', executorId?: string | null): UnifiedThread[] {
    return sortUnifiedThreads(
      [...this.cache.values()].filter(
        (t) => (t.status === status || t.isBuddyThread) && (!executorId || t.executorId === executorId),
      ),
    );
  }

  async syncAll(opts: {
    status?: 'active' | 'archived';
    limitPerRunner?: number;
    executorId?: string | null;
    force?: boolean;
  } = {}): Promise<ThreadsResponse> {
    const status = opts.status === 'archived' ? 'archived' : 'active';
    const limitPerRunner = Math.min(Math.max(1, opts.limitPerRunner ?? 80), 200);
    const targetExecutorId = opts.executorId ?? null;
    const force = opts.force === true;

    const runners = await this.controller.listDevices();
    const runnerById = new Map(runners.map((r) => [r.deviceId, r]));

    // Clear failure cooldown for runners that are now offline or removed
    for (const id of [...this.runnerBackoff.keys()]) {
      const r = runnerById.get(id);
      if (!r || !r.online || !r.remoteControlEnabled) {
        this.runnerBackoff.delete(id);
      }
    }
    for (const id of [...this.runnerMetaBackoff.keys()]) {
      const r = runnerById.get(id);
      if (!r || !r.online || !r.remoteControlEnabled) {
        this.runnerMetaBackoff.delete(id);
      }
    }
    for (const id of [...this.runnerMetaFreshUntil.keys()]) {
      const r = runnerById.get(id);
      if (!r || !r.online || !r.remoteControlEnabled) {
        this.runnerMetaFreshUntil.delete(id);
      }
    }

    for (const thread of this.cache.values()) {
      const runner = runnerById.get(thread.executorId);
      if (runner) {
        thread.executorName = runner.name;
        thread.executorOnline = runner.online && runner.remoteControlEnabled;
        if (!thread.executorOnline) thread.running = false;
      } else {
        thread.executorOnline = false;
        thread.running = false;
      }
    }

    for (const buddy of this.buddyCache.values()) {
      const runner = runnerById.get(buddy.executorId);
      if (runner) {
        buddy.executorName = runner.name;
        buddy.executorOnline = runner.online && runner.remoteControlEnabled;
        if (!buddy.executorOnline) buddy.running = false;
      } else {
        buddy.executorOnline = false;
        buddy.running = false;
      }
    }

    const activeRunners = runners.filter(
      (r) => r.online && r.remoteControlEnabled && (!targetExecutorId || r.deviceId === targetExecutorId),
    );
    const errors: RunnerSyncError[] = [];
    const unhealthyRunners: RunnerSyncError[] = [];
    const now = this.nowFn();

    await Promise.all(
      activeRunners.map(async (runner) => {
        const existingBackoff = this.runnerBackoff.get(runner.deviceId);
        if (!force && existingBackoff && now < existingBackoff.nextRetryAt) {
          unhealthyRunners.push({
            executorId: runner.deviceId,
            executorName: runner.name,
            error: existingBackoff.lastError,
            retryAt: existingBackoff.nextRetryAt,
          });
          return;
        }
        try {
          await this.controller.ensureLink(runner.deviceId);

          const metaVersionBeforeFetch = this.runnerMetaVersion.get(runner.deviceId) ?? 0;
          const existingMetaBackoff = this.runnerMetaBackoff.get(runner.deviceId);
          const metaInCooldown = !force && Boolean(existingMetaBackoff && now < existingMetaBackoff.nextRetryAt);
          const metaStillFresh = !force && (this.runnerMetaFreshUntil.get(runner.deviceId) ?? 0) > now;
          const skipMeta = metaInCooldown || metaStillFresh;
          let metaTransientError = false;

          const fetchAliases = async (): Promise<ReturnType<typeof parseHostProjectAliases>> => {
            const fallbackCached =
              this.runnerAliasesCache.get(runner.deviceId) ??
              parseHostProjectAliases(null, runner.platform || 'darwin');
            if (skipMeta) return fallbackCached;
            try {
              const res = await this.controller.invoke(runner.deviceId, 'sidebar-settings:get-project-aliases', []);
              const parsed = parseHostProjectAliases(res, runner.platform || 'darwin');
              this.runnerAliasesCache.set(runner.deviceId, parsed);
              return parsed;
            } catch (err) {
              // Only fall back to legacy channel when the host explicitly does not support the new one.
              // Transient timeouts preserve the last valid alias snapshot so project names do not flicker.
              if (isUnsupportedChannelError(err)) {
                try {
                  const legacy = await this.controller.invoke(runner.deviceId, 'local-db:project-aliases:list', []);
                  const parsed = parseHostProjectAliases(legacy, runner.platform || 'darwin');
                  this.runnerAliasesCache.set(runner.deviceId, parsed);
                  return parsed;
                } catch (legacyErr) {
                  if (!isUnsupportedChannelError(legacyErr)) {
                    metaTransientError = true;
                  }
                  return fallbackCached;
                }
              }
              metaTransientError = true;
              return fallbackCached;
            }
          };

          const fetchRecentWorkdirs = async (): Promise<string[]> => {
            const fallbackCached = this.runnerRecentWorkdirsCache.get(runner.deviceId) ?? [];
            if (skipMeta) return fallbackCached;
            try {
              const res = await this.controller.invoke(runner.deviceId, 'local-db:recent-workdirs:list', []);
              const dirs = extractRecentWorkdirPaths(res);
              this.runnerRecentWorkdirsCache.set(runner.deviceId, dirs);
              return dirs;
            } catch (err) {
              if (!isUnsupportedChannelError(err)) {
                metaTransientError = true;
              }
              return fallbackCached;
            }
          };

          const fetchBots = async (): Promise<{ ok: boolean; bots: ReturnType<typeof parseRemoteBots> }> => {
            if (skipMeta) return { ok: false, bots: [] };
            try {
              const res = await this.controller.invoke(runner.deviceId, 'local-db:bots:list', []);
              return { ok: true, bots: parseRemoteBots(res) };
            } catch (err) {
              if (!isUnsupportedChannelError(err)) {
                metaTransientError = true;
              }
              return { ok: false, bots: [] };
            }
          };

          const cachedBotIdBySession = new Map<string, string>();
          for (const cached of this.buddyCache.values()) {
            if (cached.executorId !== runner.deviceId) continue;
            if (cached.canonicalSessionId) cachedBotIdBySession.set(cached.canonicalSessionId, cached.botId);
            for (const sid of cached.sessionIds) {
              cachedBotIdBySession.set(sid, cached.botId);
            }
          }

          const fetchBuddySessionBatches = async (
            sessionIds: readonly string[],
          ): Promise<{ ok: boolean; rows: Record<string, unknown>[] }> => {
            if (sessionIds.length === 0) return { ok: true, rows: [] };
            const batchSize = 32;
            const chunks: string[][] = [];
            for (let i = 0; i < sessionIds.length; i += batchSize) {
              chunks.push(sessionIds.slice(i, i + batchSize));
            }
            const batchResults = await Promise.all(
              chunks.map((chunk) =>
                this.controller
                  .invoke(runner.deviceId, 'local-db:sessions:get-many', [chunk])
                  .then((res) => ({ ok: true as const, rows: unwrapArray(res) }))
                  .catch(() => ({ ok: false as const, rows: [] as Record<string, unknown>[] })),
              ),
            );
            const rows: Record<string, unknown>[] = [];
            for (const batch of batchResults) rows.push(...batch.rows);
            return { ok: batchResults.every((r) => r.ok), rows };
          };

          // Run `subscribe(['sessions'])` (and cached Buddy session refresh when metadata is fresh)
          // concurrently with `sessions:list` so sync avoids extra sequential cross-border RTTs.
          const prefetchCachedBuddyIds = metaStillFresh ? [...cachedBotIdBySession.keys()] : [];
          const [, rawSessions, rawActive, parsedAliases, persistentDirs, botsResult, prefetchedBuddySessions] =
            await Promise.all([
              this.controller.subscribe(runner.deviceId, ['sessions']).catch(() => undefined),
              this.controller.invoke(runner.deviceId, 'local-db:sessions:list', [
                limitPerRunner,
                status,
                { includePinned: true },
              ]),
              status === 'active'
                ? this.controller
                    .invoke(runner.deviceId, 'maker:list-active', [{ summary: true, snapshotVersion: 2 }])
                    .catch(() => [])
                : Promise.resolve([]),
              fetchAliases(),
              fetchRecentWorkdirs(),
              fetchBots(),
              prefetchCachedBuddyIds.length > 0
                ? fetchBuddySessionBatches(prefetchCachedBuddyIds)
                : Promise.resolve(null),
            ]);

          if (!skipMeta) {
            const invalidatedDuringFetch =
              (this.runnerMetaVersion.get(runner.deviceId) ?? 0) !== metaVersionBeforeFetch;
            if (invalidatedDuringFetch) {
              // A metadata change push arrived while this fetch was in flight — keep TTL
              // invalidated so the queued follow-up sync reads the updated snapshot.
              this.runnerMetaFreshUntil.delete(runner.deviceId);
            } else if (metaTransientError) {
              this.runnerMetaFreshUntil.delete(runner.deviceId);
              const prevMetaFailures = this.runnerMetaBackoff.get(runner.deviceId)?.failures ?? 0;
              const failures = prevMetaFailures + 1;
              const delayMs = Math.min(RUNNER_BACKOFF_BASE_MS * 2 ** (failures - 1), RUNNER_BACKOFF_MAX_MS);
              this.runnerMetaBackoff.set(runner.deviceId, {
                failures,
                nextRetryAt: this.nowFn() + delayMs,
              });
            } else {
              this.runnerMetaBackoff.delete(runner.deviceId);
              this.runnerMetaFreshUntil.set(runner.deviceId, this.nowFn() + META_CACHE_TTL_MS);
            }
          }

          const activeBySession = new Map<string, { running: boolean; needsYou: boolean; pendingCount: number }>();
          for (const row of unwrapArray(rawActive)) {
            const sid =
              (typeof row.sessionId === 'string' && row.sessionId) ||
              (typeof row.id === 'string' && row.id) ||
              null;
            if (!sid) continue;
            const phase = typeof row.activityPhase === 'string' ? row.activityPhase : '';
            const running = Boolean(row.isTurnRunning) || phase === 'running';
            const needsInteraction =
              phase === 'needs-interaction' ||
              Boolean(row.activityAttention) ||
              Boolean(row.hasPendingInteraction) ||
              Boolean(row.waitingForApproval) ||
              phase === 'waiting_approval' ||
              phase === 'waiting_input' ||
              phase === 'needs_input';
            const pendingCount =
              typeof row.pendingInteractionCount === 'number'
                ? Math.max(row.pendingInteractionCount, needsInteraction ? 1 : 0)
                : needsInteraction
                  ? 1
                  : 0;
            activeBySession.set(sid, { running, needsYou: pendingCount > 0 || needsInteraction, pendingCount });
          }

          const botsFetchOk = botsResult.ok;
          const remoteBots = botsResult.bots;
          const botIdBySession = new Map<string, string>(botsFetchOk ? [] : cachedBotIdBySession);
          for (const bot of remoteBots) {
            for (const sid of bot.sessionIds) {
              botIdBySession.set(sid, bot.botId);
            }
          }

          const sessionRows = unwrapArray(rawSessions);
          const existingSessionIds = new Set<string>();
          for (const row of sessionRows) {
            const sid =
              (typeof row.id === 'string' && row.id) ||
              (typeof row.sessionId === 'string' && row.sessionId) ||
              null;
            if (sid) existingSessionIds.add(sid);
          }

          // `local-db:sessions:list` intentionally excludes Buddy canonical/history/thread
          // sessions; hydrate them in bounded batches of 32 via `local-db:sessions:get-many`
          // so every Buddy conversation is discoverable and stays fresh in the Buddy sidebar.
          let fetchedBuddyRows = false;
          if (prefetchedBuddySessions) {
            fetchedBuddyRows = prefetchedBuddySessions.ok;
            if (!fetchedBuddyRows) {
              this.runnerMetaFreshUntil.delete(runner.deviceId);
            }
            for (const row of prefetchedBuddySessions.rows) {
              const sid =
                (typeof row.id === 'string' && row.id) ||
                (typeof row.sessionId === 'string' && row.sessionId) ||
                null;
              if (!sid || existingSessionIds.has(sid)) continue;
              if (typeof row.status === 'string' && row.status === 'deleted') continue;
              existingSessionIds.add(sid);
              sessionRows.push(row);
            }
          } else {
            const missingBuddySessionIds = [...botIdBySession.keys()].filter(
              (sid) => !existingSessionIds.has(sid),
            );
            fetchedBuddyRows = botsFetchOk && missingBuddySessionIds.length === 0;
            if (missingBuddySessionIds.length > 0) {
              const hydrated = await fetchBuddySessionBatches(missingBuddySessionIds);
              fetchedBuddyRows = botsFetchOk && hydrated.ok;
              if (!fetchedBuddyRows) {
                this.runnerMetaFreshUntil.delete(runner.deviceId);
              }
              for (const row of hydrated.rows) {
                const sid =
                  (typeof row.id === 'string' && row.id) ||
                  (typeof row.sessionId === 'string' && row.sessionId) ||
                  null;
                if (!sid || existingSessionIds.has(sid)) continue;
                if (typeof row.status === 'string' && row.status === 'deleted') continue;
                existingSessionIds.add(sid);
                sessionRows.push(row);
              }
            }
          }

          const preparedSessions = sessionRows
            .map((row) => {
              const sid =
                (typeof row.id === 'string' && row.id) ||
                (typeof row.sessionId === 'string' && row.sessionId) ||
                null;
              if (!sid) return null;
              const key = makeThreadKey(runner.deviceId, sid);
              const prev = this.cache.get(key);
              const updatedAt = asTimestamp(
                row.lastActivityAt ?? row.updatedAt ?? row.lastMessageAt ?? row.createdAt,
                prev?.updatedAt ?? 0,
              );
              const createdAt = asTimestamp(row.createdAt, prev?.createdAt ?? updatedAt);
              const workingDir =
                typeof row.workingDir === 'string' && row.workingDir.trim() ? row.workingDir.trim() : null;
              const companion =
                row.companion && typeof row.companion === 'object'
                  ? (row.companion as Record<string, unknown>)
                  : null;
              const companionId =
                (typeof companion?.id === 'string' && companion.id.trim()) ||
                botIdBySession.get(sid) ||
                null;
              const isBuddyThread =
                Boolean(companionId) ||
                (typeof row.source === 'string' && row.source.toLowerCase() === 'bot');
              const rawProjectDir =
                (typeof row.projectDir === 'string' && row.projectDir.trim()) ||
                (typeof companion?.taskProjectDir === 'string' && companion.taskProjectDir.trim()) ||
                workingDir;
              const projectDir = collapseWorktreeDir(rawProjectDir);
              const remoteHostId =
                typeof row.remoteHostId === 'string' && row.remoteHostId.trim()
                  ? row.remoteHostId.trim()
                  : null;
              return {
                row,
                sid,
                key,
                prev,
                updatedAt,
                createdAt,
                workingDir,
                projectDir,
                remoteHostId,
                companionId,
                isBuddyThread,
              };
            })
            .filter((item): item is NonNullable<typeof item> => item !== null);

          const projectNames = resolveRunnerProjectNames({
            platform: parsedAliases.platform,
            aliases: parsedAliases.aliases,
            persistentDirs,
            sessions: preparedSessions.map((s) => ({
              projectDir: s.projectDir,
              remoteHostId: s.remoteHostId,
              createdAt: s.createdAt,
            })),
          });

          const seenIds = new Set<string>();
          const runnerThreads: UnifiedThread[] = [];
          for (const {
            row,
            sid,
            key,
            prev,
            updatedAt,
            createdAt,
            workingDir,
            projectDir,
            remoteHostId,
            companionId,
            isBuddyThread,
          } of preparedSessions) {
            seenIds.add(key);

            const activeMeta = activeBySession.get(sid);
            const liveCount = this.liveInteractions.get(key)?.size ?? 0;
            const pendingInteractionCount = Math.max(activeMeta?.pendingCount ?? 0, liveCount);
            const compKey = projectDir
              ? projectComparisonKey(buildHostProjectKey(projectDir, remoteHostId), parsedAliases.platform)
              : null;
            const projectName =
              (compKey ? projectNames.get(compKey) : null) ?? extractProjectBasename(projectDir);
            const needsYou = pendingInteractionCount > 0 || Boolean(activeMeta?.needsYou);

            const thread: UnifiedThread = {
              id: key,
              sessionId: sid,
              executorId: runner.deviceId,
              executorName: runner.name,
              executorOnline: true,
              title: (typeof row.title === 'string' && row.title.trim()) || 'Untitled thread',
              preview: extractPreview(row) ?? prev?.preview ?? null,
              workingDir,
              projectDir,
              projectName,
              companionId,
              isBuddyThread,
              agentKind: typeof row.agentKind === 'string' && row.agentKind.trim() ? row.agentKind : null,
              model: typeof row.model === 'string' && row.model.trim() ? row.model : null,
              status:
                typeof row.status === 'string' && row.status === 'archived'
                  ? 'archived'
                  : isBuddyThread
                    ? 'active'
                    : status,
              pinned: Boolean(row.pinned ?? row.isPinned ?? row.pinnedAt),
              running: activeMeta?.running ?? false,
              needsYou,
              waitingOn: resolveWaitingOn(row, needsYou),
              pendingInteractionCount,
              createdAt,
              updatedAt,
            };
            this.cache.set(key, thread);
            runnerThreads.push(thread);
          }

          for (const [key, cached] of this.cache.entries()) {
            if (cached.executorId !== runner.deviceId || seenIds.has(key)) continue;
            if (cached.isBuddyThread) {
              if (fetchedBuddyRows) this.cache.delete(key);
            } else if (cached.status === status) {
              this.cache.delete(key);
            }
          }

          // Reconcile Buddies for this runner (authoritative `local-db:bots:list` + fallback from companion sessions)
          const seenBuddyIds = new Set<string>();
          const byBotId = new Map<string, BuddyProfile>();
          if (!botsFetchOk) {
            // Preserve previously synced Buddy profiles (name, avatar, templateId, canonicalThreadId)
            // when `bots:list` fails transiently or metadata is in cooldown, refreshing live activity below.
            for (const cached of this.buddyCache.values()) {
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

          // Attach activity metrics + synthesize fallback Buddy if sessions reference a companion not in rawBots
          const allRunnerCached = [...this.cache.values()].filter((t) => t.executorId === runner.deviceId);
          for (const t of allRunnerCached) {
            const bid = t.companionId ?? botIdBySession.get(t.sessionId) ?? null;
            if (!bid) continue;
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
            this.buddyCache.set(profile.id, profile);
          }
          if (botsFetchOk) {
            for (const [bKey, cached] of this.buddyCache.entries()) {
              if (cached.executorId === runner.deviceId && !seenBuddyIds.has(bKey)) {
                this.buddyCache.delete(bKey);
              }
            }
          }
          this.runnerBackoff.delete(runner.deviceId);
          void runnerThreads;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (isLocalControllerNotReadyError(error)) {
            // Local relay socket is still connecting/reconnecting — do not lock out remote
            // runners for 15s; let the upcoming `status:online` event sync them immediately.
            errors.push({
              executorId: runner.deviceId,
              executorName: runner.name,
              error: message,
            });
            return;
          }
          const prevFailures = this.runnerBackoff.get(runner.deviceId)?.failures ?? 0;
          const failures = prevFailures + 1;
          const delayMs = Math.min(RUNNER_BACKOFF_BASE_MS * 2 ** (failures - 1), RUNNER_BACKOFF_MAX_MS);
          const retryAt = this.nowFn() + delayMs;
          this.runnerBackoff.set(runner.deviceId, { failures, nextRetryAt: retryAt, lastError: message });
          const entry: RunnerSyncError = {
            executorId: runner.deviceId,
            executorName: runner.name,
            error: message,
            retryAt,
          };
          errors.push(entry);
          unhealthyRunners.push(entry);
        }
      }),
    );

    const threads = this.getCachedSnapshot(status, targetExecutorId);
    const buddies = mergeBuddiesAcrossRunners(
      [...this.buddyCache.values()].filter((b) => !targetExecutorId || b.executorId === targetExecutorId),
    );
    const counts = {
      total: threads.length,
      running: threads.filter((t) => t.running).length,
      needsYou: threads.filter((t) => t.needsYou).length,
    };

    return { threads, buddies, counts, runners, errors, unhealthyRunners };
  }
}
