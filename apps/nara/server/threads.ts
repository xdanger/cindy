import type { Topic } from '@cindy/device-link';
import type { RunnerDevice } from './controller.ts';

export type ThreadWaitingOn = 'none' | 'user' | 'schedule';

export interface UnifiedThread {
  /** Composite stable key `${executorId}::${sessionId}` */
  id: string;
  sessionId: string;
  executorId: string;
  executorName: string;
  executorOnline: boolean;
  title: string;
  preview: string | null;
  workingDir: string | null;
  /** Canonical project directory after collapsing git worktree paths. */
  projectDir: string | null;
  /** Display project name (basename of projectDir), shared across runners. */
  projectName: string | null;
  agentKind: string | null;
  model: string | null;
  status: 'active' | 'archived';
  pinned: boolean;
  running: boolean;
  needsYou: boolean;
  waitingOn: ThreadWaitingOn;
  pendingInteractionCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface ThreadAggregationResult {
  threads: UnifiedThread[];
  counts: {
    total: number;
    running: number;
    needsYou: number;
  };
  runners: RunnerDevice[];
  errors: Array<{ executorId: string; executorName: string; error: string }>;
}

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

const WORKTREE_CONTAINERS: ReadonlyArray<readonly string[]> = [
  ['.cindy-worktrees'],
  ['.xdt-worktrees'],
  ['.worktrees'],
  ['.claude', 'worktrees'],
];

/**
 * Collapse Cindy/conventional git worktree directories back to their base project repo,
 * mirroring `packages/maker-shared/src/worktreePaths.ts` so threads running in worktrees
 * group under the real project instead of random worktree names.
 */
export function collapseWorktreeDir(rawDir: string | null | undefined): string | null {
  if (typeof rawDir !== 'string') return null;
  const trimmed = rawDir.trim();
  if (!trimmed) return null;
  const allowBackslash = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\');
  const sepRegex = allowBackslash ? /[\\/]+/ : /\/+/;
  const cleaned = trimmed.replace(allowBackslash ? /[\\/]+$/ : /\/+$/, '');
  if (!cleaned) return null;

  const isPosixAbs = cleaned.startsWith('/');
  const parts = cleaned.split(sepRegex).filter(Boolean);
  for (let i = 0; i < parts.length; i += 1) {
    for (const container of WORKTREE_CONTAINERS) {
      if (i + container.length >= parts.length) continue;
      const matches = container.every((seg, offset) =>
        allowBackslash
          ? parts[i + offset].toLowerCase() === seg.toLowerCase()
          : parts[i + offset] === seg,
      );
      if (matches && i > 0) {
        const baseParts = parts.slice(0, i);
        if (isPosixAbs) return `/${baseParts.join('/')}`;
        if (allowBackslash) return baseParts.join('\\');
        return baseParts.join('/');
      }
    }
  }
  return cleaned;
}

export function extractProjectName(projectDir: string | null): string | null {
  if (!projectDir) return null;
  const cleaned = projectDir.replace(/[\\/]+$/, '');
  if (!cleaned) return null;
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? null;
}

function resolveWaitingOn(row: Record<string, unknown>, needsYou: boolean): ThreadWaitingOn {
  if (needsYou) return 'user';
  const source = typeof row.source === 'string' ? row.source.toLowerCase().trim() : '';
  const companion =
    row.companion && typeof row.companion === 'object'
      ? (row.companion as Record<string, unknown>)
      : null;
  const snoozedUntil = asTimestamp(row.snoozedUntil, 0);
  if (
    source === 'scheduler' ||
    source === 'schedule' ||
    source === 'routine' ||
    Boolean(companion?.routineId) ||
    (typeof row.title === 'string' && row.title.startsWith('[Schedule] ')) ||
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

/**
 * Aggregates threads from every online Cindy runner into ONE flat, chronologically
 * ordered list — mirroring Amp's design where threads are first-class and runners
 * are purely execution backends (never sidebar buckets/filters/folders).
 */
const MAX_LIVE_PATCH_ENTRIES = 256;
const LIVE_PATCH_TTL_MS = 60_000;

interface LiveSessionPatch {
  deviceId: string;
  seq: number;
  activityAt: number | null;
  status: 'active' | 'archived' | 'deleted' | null;
  recordedAtMs: number;
}

export class ThreadAggregator {
  private readonly cache = new Map<string, UnifiedThread>();
  private readonly liveInteractions = new Map<string, Set<string>>();
  private readonly liveSessionPatches = new Map<string, LiveSessionPatch>();
  private readonly inFlightRunnerSyncCounts = new Map<string, number>();
  private patchPushSeq = 0;
  private generation = 0;

  constructor(private readonly controller: ThreadControllerPort) {}

  clear(): void {
    this.generation += 1;
    this.cache.clear();
    this.liveInteractions.clear();
    this.liveSessionPatches.clear();
    this.inFlightRunnerSyncCounts.clear();
    this.patchPushSeq = 0;
  }

  private recordLivePatch(
    deviceId: string,
    key: string,
    update: { activityAt?: number | null; status?: 'active' | 'archived' | 'deleted' | null },
  ): void {
    const prev = this.liveSessionPatches.get(key);
    const nextStatus = update.status !== undefined ? update.status : (prev?.status ?? null);
    const nextActivityAt =
      nextStatus === 'deleted'
        ? null
        : Math.max(prev?.activityAt ?? 0, update.activityAt ?? 0) || null;
    this.liveSessionPatches.delete(key);
    this.liveSessionPatches.set(key, {
      deviceId,
      seq: ++this.patchPushSeq,
      activityAt: nextActivityAt,
      status: nextStatus,
      recordedAtMs: Date.now(),
    });
    while (this.liveSessionPatches.size > MAX_LIVE_PATCH_ENTRIES) {
      const oldestKey = this.liveSessionPatches.keys().next().value as string | undefined;
      if (!oldestKey) break;
      this.liveSessionPatches.delete(oldestKey);
    }
  }

  private hasPendingPatchForRunner(deviceId: string, now: number): boolean {
    for (const entry of this.liveSessionPatches.values()) {
      if (entry.deviceId === deviceId && now - entry.recordedAtMs < LIVE_PATCH_TTL_MS) {
        return true;
      }
    }
    return false;
  }

  private clearLivePatchesForRunner(deviceId: string): void {
    for (const [key, entry] of this.liveSessionPatches.entries()) {
      if (entry.deviceId === deviceId) {
        this.liveSessionPatches.delete(key);
      }
    }
  }

  private pruneLivePatchesForRunner(deviceId: string, completedSeq: number, now: number): void {
    for (const [key, entry] of this.liveSessionPatches.entries()) {
      if (
        (entry.deviceId === deviceId && entry.seq <= completedSeq) ||
        now - entry.recordedAtMs >= LIVE_PATCH_TTL_MS
      ) {
        this.liveSessionPatches.delete(key);
      }
    }
  }

  /**
   * Apply a real-time push event from any runner to keep the flat list & badges
   * (`Needs You` / `Running` / latest preview) fresh without full reloads.
   */
  applyRemotePush(deviceId: string, channel: string, payload: unknown): boolean {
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

    if (channel === 'local-db:sessions:patched' && sessionId) {
      const key = makeThreadKey(deviceId, sessionId);
      const thread = this.cache.get(key);
      const patch = p.patch && typeof p.patch === 'object' ? (p.patch as Record<string, unknown>) : null;
      let changed = false;
      const patchStatus =
        patch?.status === 'deleted' || patch?.status === 'archived' || patch?.status === 'active'
          ? patch.status
          : null;
      const activityTs = patch ? asTimestamp(patch.lastActivityAt ?? patch.userSendAt, 0) : 0;
      if (patchStatus !== null || activityTs > 0) {
        this.recordLivePatch(deviceId, key, {
          ...(patchStatus !== null ? { status: patchStatus } : {}),
          ...(activityTs > 0 ? { activityAt: activityTs } : {}),
        });
      }
      if (patchStatus === 'deleted') {
        return this.cache.delete(key);
      }
      if (patchStatus === 'archived' && thread && thread.status !== 'archived') {
        thread.status = 'archived';
        changed = true;
      } else if (patchStatus === 'active' && thread && thread.status !== 'active') {
        thread.status = 'active';
        changed = true;
      }
      if (thread && activityTs > 0) {
        thread.updatedAt = Math.max(thread.updatedAt, activityTs);
        changed = true;
      }
      return changed;
    }

    if (channel === 'local-db:messages:created' && sessionId) {
      const key = makeThreadKey(deviceId, sessionId);
      const thread = this.cache.get(key);
      const msg = p.message && typeof p.message === 'object' ? (p.message as Record<string, unknown>) : null;
      if (thread && msg && (msg.role === 'user' || msg.role === 'assistant') && typeof msg.content === 'string') {
        const cleaned = msg.content.replace(/\s+/g, ' ').trim();
        if (cleaned && !cleaned.startsWith('{') && !cleaned.startsWith('[')) {
          thread.preview = cleaned.slice(0, 140);
          return true;
        }
      }
    }

    return false;
  }

  /** Update cached executor online flags when presence changes. */
  markExecutorOnline(deviceId: string, online: boolean): void {
    if (!online) {
      this.clearLivePatchesForRunner(deviceId);
    }
    for (const thread of this.cache.values()) {
      if (thread.executorId === deviceId) {
        thread.executorOnline = online;
        if (!online) {
          thread.running = false;
        }
      }
    }
  }

  /** Return a single cached thread by composite key without network I/O. */
  getCachedThread(threadId: string): UnifiedThread | undefined {
    return this.cache.get(threadId);
  }

  /** Return current flat sorted snapshot without network I/O. */
  getCachedSnapshot(status: 'active' | 'archived' = 'active'): UnifiedThread[] {
    return sortUnifiedThreads(
      [...this.cache.values()].filter((t) => t.status === status),
    );
  }

  /**
   * Discover all runners, sync threads from all online remote-control-enabled
   * runners in parallel, and return one unified flat list.
   */
  async syncAll(opts: { status?: 'active' | 'archived'; limitPerRunner?: number } = {}): Promise<ThreadAggregationResult> {
    const status = opts.status === 'archived' ? 'archived' : 'active';
    const limitPerRunner = Math.min(Math.max(1, opts.limitPerRunner ?? 80), 200);

    const runners = await this.controller.listDevices();
    const runnerById = new Map(runners.map((r) => [r.deviceId, r]));

    // Update online status on cached threads for runners that went offline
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

    const activeRunners = runners.filter((r) => r.online && r.remoteControlEnabled);
    const errors: Array<{ executorId: string; executorName: string; error: string }> = [];

    const startGen = this.generation;
    await Promise.all(
      activeRunners.map(async (runner) => {
        let syncRegistered = false;
        let hadPriorInFlightSync = false;
        let patchSeqBeforeFetch = 0;
        try {
          await this.controller.ensureLink(runner.deviceId);
          if (this.generation !== startGen) return;
          const priorInFlight = this.inFlightRunnerSyncCounts.get(runner.deviceId) ?? 0;
          hadPriorInFlightSync = priorInFlight > 0;
          patchSeqBeforeFetch = this.patchPushSeq;
          const needsFreshList = this.hasPendingPatchForRunner(runner.deviceId, Date.now());
          this.inFlightRunnerSyncCounts.set(runner.deviceId, priorInFlight + 1);
          syncRegistered = true;
          await this.controller.subscribe(runner.deviceId, ['sessions']).catch(() => undefined);

          const listOptions = needsFreshList
            ? { includePinned: true, fresh: true }
            : { includePinned: true };
          const [rawSessions, rawActive] = await Promise.all([
            this.controller.invoke(runner.deviceId, 'local-db:sessions:list', [
              limitPerRunner,
              status,
              listOptions,
            ]),
            status === 'active'
              ? this.controller
                  .invoke(runner.deviceId, 'maker:list-active', [{ summary: true, snapshotVersion: 2 }])
                  .catch(() => [])
              : Promise.resolve([]),
          ]);
          if (this.generation !== startGen) return;

          const activeBySession = new Map<
            string,
            { running: boolean; needsYou: boolean; pendingCount: number }
          >();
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
            activeBySession.set(sid, {
              running,
              needsYou: pendingCount > 0 || needsInteraction,
              pendingCount,
            });
          }

          const reconcileNow = Date.now();
          const isSoleRunnerSync = (this.inFlightRunnerSyncCounts.get(runner.deviceId) ?? 0) <= 1;
          const seenIds = new Set<string>();
          for (const row of unwrapArray(rawSessions)) {
            const sid =
              (typeof row.id === 'string' && row.id) ||
              (typeof row.sessionId === 'string' && row.sessionId) ||
              null;
            if (!sid) continue;
            const key = makeThreadKey(runner.deviceId, sid);
            seenIds.add(key);

            const livePatch = this.liveSessionPatches.get(key);
            const livePatchActive =
              livePatch != null && reconcileNow - livePatch.recordedAtMs < LIVE_PATCH_TTL_MS;
            const mayPredatePatch =
              livePatchActive && (livePatch.seq > patchSeqBeforeFetch || hadPriorInFlightSync);
            if (mayPredatePatch) {
              if (livePatch.status === 'deleted') continue;
              if (livePatch.status !== null && livePatch.status !== status) continue;
            }
            const prev = this.cache.get(key);
            const activeMeta = activeBySession.get(sid);
            const liveCount = this.liveInteractions.get(key)?.size ?? 0;
            const pendingInteractionCount = Math.max(activeMeta?.pendingCount ?? 0, liveCount);
            let updatedAt = asTimestamp(
              row.lastActivityAt ?? row.updatedAt ?? row.lastMessageAt ?? row.createdAt,
              prev?.updatedAt ?? 0,
            );
            if (mayPredatePatch && livePatch.activityAt != null && updatedAt < livePatch.activityAt) {
              updatedAt = livePatch.activityAt;
            }
            const createdAt = asTimestamp(row.createdAt, prev?.createdAt ?? updatedAt);
            const workingDir =
              typeof row.workingDir === 'string' && row.workingDir.trim() ? row.workingDir.trim() : null;
            const companion =
              row.companion && typeof row.companion === 'object'
                ? (row.companion as Record<string, unknown>)
                : null;
            const rawProjectDir =
              (typeof row.projectDir === 'string' && row.projectDir.trim()) ||
              (typeof companion?.taskProjectDir === 'string' && companion.taskProjectDir.trim()) ||
              workingDir;
            const projectDir = collapseWorktreeDir(rawProjectDir);
            const projectName = extractProjectName(projectDir);
            const needsYou = pendingInteractionCount > 0 || Boolean(activeMeta?.needsYou);

            this.cache.set(key, {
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
              agentKind: typeof row.agentKind === 'string' && row.agentKind.trim() ? row.agentKind : null,
              model: typeof row.model === 'string' && row.model.trim() ? row.model : null,
              status,
              pinned: Boolean(row.pinned ?? row.isPinned ?? row.pinnedAt),
              running: activeMeta?.running ?? false,
              needsYou,
              waitingOn: resolveWaitingOn(row, needsYou),
              pendingInteractionCount,
              createdAt,
              updatedAt,
            });
          }

          // Remove stale threads for this runner & status that no longer exist on the runner
          for (const [key, cached] of this.cache.entries()) {
            if (cached.executorId === runner.deviceId && cached.status === status && !seenIds.has(key)) {
              const livePatch = this.liveSessionPatches.get(key);
              const mayPredatePatch =
                livePatch != null &&
                reconcileNow - livePatch.recordedAtMs < LIVE_PATCH_TTL_MS &&
                (livePatch.seq > patchSeqBeforeFetch || hadPriorInFlightSync);
            const shouldPreservePatchedRow =
              mayPredatePatch &&
              (livePatch.status === status ||
                (status === 'active' &&
                  livePatch.activityAt != null &&
                  livePatch.status !== 'archived' &&
                  livePatch.status !== 'deleted'));
            if (shouldPreservePatchedRow) {
              continue;
            }
              this.cache.delete(key);
            }
          }
          if (isSoleRunnerSync) {
            this.pruneLivePatchesForRunner(runner.deviceId, patchSeqBeforeFetch, reconcileNow);
          }
        } catch (error) {
          errors.push({
            executorId: runner.deviceId,
            executorName: runner.name,
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          if (syncRegistered && this.generation === startGen) {
            const nextCount = (this.inFlightRunnerSyncCounts.get(runner.deviceId) ?? 1) - 1;
            if (nextCount <= 0) {
              this.inFlightRunnerSyncCounts.delete(runner.deviceId);
            } else {
              this.inFlightRunnerSyncCounts.set(runner.deviceId, nextCount);
            }
          }
        }
      }),
    );

    const threads = this.getCachedSnapshot(status);
    const counts = {
      total: threads.length,
      running: threads.filter((t) => t.running).length,
      needsYou: threads.filter((t) => t.needsYou).length,
    };

    return { threads, counts, runners, errors };
  }
}

export function sortUnifiedThreads(threads: UnifiedThread[]): UnifiedThread[] {
  return [...threads].sort(
    (a, b) =>
      (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0) ||
      (b.updatedAt || 0) - (a.updatedAt || 0) ||
      (b.createdAt || 0) - (a.createdAt || 0) ||
      a.id.localeCompare(b.id),
  );
}
