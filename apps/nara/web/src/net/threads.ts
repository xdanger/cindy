/**
 * Browser-side thread aggregator: syncs threads from either a selected Cindy device
 * or all online remote-control-enabled devices into one flat, sorted list.
 */
import type { Topic } from '@cindy/device-link';
import type { RunnerDevice, ThreadWaitingOn, ThreadsResponse, UnifiedThread } from '../types';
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

export class BrowserThreadAggregator {
  private readonly cache = new Map<string, UnifiedThread>();
  private readonly liveInteractions = new Map<string, Set<string>>();

  constructor(private readonly controller: ThreadControllerPort) {}

  clear(): void {
    this.cache.clear();
    this.liveInteractions.clear();
  }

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

  markExecutorOnline(deviceId: string, online: boolean): void {
    for (const thread of this.cache.values()) {
      if (thread.executorId === deviceId) {
        thread.executorOnline = online;
        if (!online) thread.running = false;
      }
    }
  }

  getCachedThread(threadId: string): UnifiedThread | undefined {
    return this.cache.get(threadId);
  }

  getCachedSnapshot(status: 'active' | 'archived' = 'active', executorId?: string | null): UnifiedThread[] {
    return sortUnifiedThreads(
      [...this.cache.values()].filter(
        (t) => t.status === status && (!executorId || t.executorId === executorId),
      ),
    );
  }

  async syncAll(opts: {
    status?: 'active' | 'archived';
    limitPerRunner?: number;
    executorId?: string | null;
  } = {}): Promise<ThreadsResponse> {
    const status = opts.status === 'archived' ? 'archived' : 'active';
    const limitPerRunner = Math.min(Math.max(1, opts.limitPerRunner ?? 80), 200);
    const targetExecutorId = opts.executorId ?? null;

    const runners = await this.controller.listDevices();
    const runnerById = new Map(runners.map((r) => [r.deviceId, r]));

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

    const activeRunners = runners.filter(
      (r) => r.online && r.remoteControlEnabled && (!targetExecutorId || r.deviceId === targetExecutorId),
    );
    const errors: Array<{ executorId: string; executorName: string; error: string }> = [];

    await Promise.all(
      activeRunners.map(async (runner) => {
        try {
          await this.controller.ensureLink(runner.deviceId);
          await this.controller.subscribe(runner.deviceId, ['sessions']).catch(() => undefined);

          const [rawSessions, rawActive, rawAliases, rawRecentWorkdirs] = await Promise.all([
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
            this.controller
              .invoke(runner.deviceId, 'sidebar-settings:get-project-aliases', [])
              .catch(() =>
                this.controller
                  .invoke(runner.deviceId, 'local-db:project-aliases:list', [])
                  .catch(() => null),
              ),
            this.controller
              .invoke(runner.deviceId, 'local-db:recent-workdirs:list', [])
              .catch(() => []),
          ]);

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

          const parsedAliases = parseHostProjectAliases(rawAliases, runner.platform || 'darwin');
          const persistentDirs = extractRecentWorkdirPaths(rawRecentWorkdirs);
          const sessionRows = unwrapArray(rawSessions);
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
              const rawProjectDir =
                (typeof row.projectDir === 'string' && row.projectDir.trim()) ||
                (typeof companion?.taskProjectDir === 'string' && companion.taskProjectDir.trim()) ||
                workingDir;
              const projectDir = collapseWorktreeDir(rawProjectDir);
              const remoteHostId =
                typeof row.remoteHostId === 'string' && row.remoteHostId.trim()
                  ? row.remoteHostId.trim()
                  : null;
              return { row, sid, key, prev, updatedAt, createdAt, workingDir, projectDir, remoteHostId };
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
          for (const { row, sid, key, prev, updatedAt, createdAt, workingDir, projectDir, remoteHostId } of preparedSessions) {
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

          for (const [key, cached] of this.cache.entries()) {
            if (cached.executorId === runner.deviceId && cached.status === status && !seenIds.has(key)) {
              this.cache.delete(key);
            }
          }
        } catch (error) {
          errors.push({
            executorId: runner.deviceId,
            executorName: runner.name,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }),
    );

    const threads = this.getCachedSnapshot(status, targetExecutorId);
    const counts = {
      total: threads.length,
      running: threads.filter((t) => t.running).length,
      needsYou: threads.filter((t) => t.needsYou).length,
    };

    return { threads, counts, runners, errors };
  }
}
