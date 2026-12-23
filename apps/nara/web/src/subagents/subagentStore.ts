import { registerAccountCacheReset } from '../accountCacheReset';
import { isBackgroundCommandChannelMissing } from '../backgroundCommands';
import { readRemotePush } from '../net/remoteEvents';
import { parseThreadKey } from '../threadKey';
import {
  mergeSubagentRuns,
  parseSubagentRunDetail,
  parseSubagentRunsPage,
  readSubagentRunsChanged,
  type SubagentRun,
} from './subagentModel';

export const SUBAGENT_LIST_LIMIT = 25;
export const SUBAGENT_REFRESH_DEBOUNCE_MS = 250;
export const SUBAGENT_POLL_MS = 5_000;
const MAX_OLDER_READS = 8;
const UNSUPPORTED_RECHECK_MS = 10 * 60_000;

export interface SubagentRunsApi {
  listSubagentRuns(threadId: string, page?: { cursor?: string; limit?: number }): Promise<unknown>;
  readSubagentRun(
    threadId: string,
    run: { provider: string; runIdOrAlias: string },
  ): Promise<unknown>;
  listBackgroundCommands(threadId: string): Promise<unknown>;
  subscribeEvents(listener: (event: { type: string; data?: unknown }) => void): () => void;
}

export interface SubagentRunsSnapshot {
  runs: SubagentRun[];
  workflowTaskIds: string[];
  hasMore: boolean;
  loadingMore: boolean;
  revision: number;
}

export const EMPTY_SUBAGENT_RUNS: SubagentRunsSnapshot = {
  runs: [],
  workflowTaskIds: [],
  hasMore: false,
  loadingMore: false,
  revision: 0,
};

const unsupportedUntil = new Map<string, number>();
let unsupportedEpoch = 0;

export function clearSubagentUnsupportedCache(): void {
  unsupportedEpoch += 1;
  unsupportedUntil.clear();
}

registerAccountCacheReset(clearSubagentUnsupportedCache);

export function readWorkflowTaskIds(raw: unknown): string[] {
  const tasks = (raw as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(tasks)) return [];
  return tasks.flatMap((task: unknown) => {
    const rec = task as { taskId?: unknown; taskType?: unknown } | null;
    return rec?.taskType === 'local_workflow' && typeof rec.taskId === 'string' && rec.taskId
      ? [rec.taskId]
      : [];
  });
}

export class SubagentRunsStore {
  private snapshot = EMPTY_SUBAGENT_RUNS;
  private readonly listeners = new Set<() => void>();
  private readonly executorId: string;
  private readonly sessionId: string;
  private unsubscribe: (() => void) | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private watchers = 0;
  private changePush = true;
  private nextCursor: string | null = null;
  private pagedPastHead = false;
  private inFlight = false;
  private again = false;
  private loaded = false;
  private stopped = true;
  private epoch = 0;
  private resetEpoch = 0;
  private readonly olderReadAt = new Map<string, number>();
  private olderReads = 0;

  constructor(
    private readonly api: SubagentRunsApi,
    readonly threadId: string,
  ) {
    const parsed = parseThreadKey(threadId);
    this.executorId = parsed?.executorId ?? '';
    this.sessionId = parsed?.sessionId ?? '';
  }

  getSnapshot = (): SubagentRunsSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.start();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stop();
    };
  };

  watch(): () => void {
    this.watchers += 1;
    this.syncPoll();
    return () => {
      this.watchers -= 1;
      this.syncPoll();
    };
  }

  refresh(): void {
    if (this.stopped || !this.sessionId) return;
    if ((unsupportedUntil.get(this.executorId) ?? 0) > Date.now()) return;
    if (this.inFlight) {
      this.again = true;
      return;
    }
    this.inFlight = true;
    void this.load().finally(() => {
      this.inFlight = false;
      if (this.again) {
        this.again = false;
        this.schedule();
      }
    });
  }

  async loadMore(): Promise<void> {
    const cursor = this.nextCursor;
    if (!cursor || this.snapshot.loadingMore) return;
    const epoch = this.epoch;
    this.set({ loadingMore: true });
    try {
      const page = parseSubagentRunsPage(
        await this.api.listSubagentRuns(this.threadId, { cursor, limit: SUBAGENT_LIST_LIMIT }),
      );
      if (epoch !== this.epoch) {
        this.set({ loadingMore: false });
        return;
      }
      this.pagedPastHead = true;
      this.nextCursor = page.nextCursor;
      this.set({
        runs: mergeSubagentRuns(this.snapshot.runs, page.runs),
        hasMore: page.nextCursor !== null,
        loadingMore: false,
      });
    } catch {
      this.set({ loadingMore: false });
    }
  }

  private start(): void {
    this.stopped = false;
    this.unsubscribe = this.api.subscribeEvents((event) => {
      if (event.type !== 'remote-push') return;
      const changed = readSubagentRunsChanged(event.data);
      if (changed) {
        if (changed.deviceId === this.executorId && changed.sessionId === this.sessionId) {
          if (changed.runId === null) this.invalidate();
          else this.olderReadAt.delete(changed.runId);
          this.schedule();
        }
        return;
      }
      const push = readRemotePush(event.data);
      if (
        push?.kind === 'maker-event' &&
        push.threadId === this.threadId &&
        push.event.type === 'agent_task_update'
      ) {
        this.schedule();
      }
    });
    this.refresh();
  }

  reset(): void {
    this.resetEpoch += 1;
    this.invalidate();
    this.again = false;
    this.set(EMPTY_SUBAGENT_RUNS);
  }

  private invalidate(): void {
    this.epoch += 1;
    this.loaded = false;
    this.pagedPastHead = false;
    this.nextCursor = null;
    this.olderReadAt.clear();
  }

  private stop(): void {
    this.invalidate();
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.debounce !== null) clearTimeout(this.debounce);
    this.debounce = null;
    this.syncPoll();
  }

  private schedule(): void {
    if (this.stopped || this.debounce !== null) return;
    this.debounce = setTimeout(() => {
      this.debounce = null;
      this.refresh();
    }, SUBAGENT_REFRESH_DEBOUNCE_MS);
  }

  private syncPoll(): void {
    const needed = !this.stopped && this.watchers > 0 && !this.changePush;
    if (needed && this.poll === null) {
      this.poll = setInterval(() => {
        if (typeof document === 'undefined' || !document.hidden) this.refresh();
      }, SUBAGENT_POLL_MS);
    } else if (!needed && this.poll !== null) {
      clearInterval(this.poll);
      this.poll = null;
    }
  }

  private async load(): Promise<void> {
    const epoch = this.epoch;
    const resetGen = this.resetEpoch;
    const unsupportedGen = unsupportedEpoch;
    const [runs, tasks] = await Promise.allSettled([
      this.api.listSubagentRuns(this.threadId, { limit: SUBAGENT_LIST_LIMIT }),
      this.api.listBackgroundCommands(this.threadId),
    ]);
    if (resetGen === this.resetEpoch && tasks.status === 'fulfilled') {
      const seen = this.snapshot.workflowTaskIds;
      const fresh = readWorkflowTaskIds(tasks.value).filter((id) => !seen.includes(id));
      if (fresh.length > 0) this.set({ workflowTaskIds: [...fresh, ...seen] });
    }
    if (runs.status === 'rejected') {
      if (
        unsupportedGen === unsupportedEpoch &&
        isBackgroundCommandChannelMissing(runs.reason)
      ) {
        unsupportedUntil.set(this.executorId, Date.now() + UNSUPPORTED_RECHECK_MS);
      }
      return;
    }
    if (epoch !== this.epoch) {
      if (!this.stopped) this.again = true;
      return;
    }
    const page = parseSubagentRunsPage(runs.value);
    if (!page.supported) return;
    this.changePush = page.changePush;
    this.syncPoll();
    if (!this.pagedPastHead) this.nextCursor = page.nextCursor;
    const keep = this.loaded && (this.pagedPastHead || page.nextCursor !== null);
    const older = keep ? await this.readOlderRunning(page.runs) : null;
    if (epoch !== this.epoch) {
      this.again = true;
      return;
    }
    this.loaded = true;
    const known = keep ? this.snapshot.runs.filter((run) => !older?.gone.has(run.id)) : [];
    this.set({
      runs: mergeSubagentRuns(known, [...page.runs, ...(older?.runs ?? [])]),
      hasMore: this.nextCursor !== null,
      revision: this.snapshot.revision + 1,
    });
  }

  private async readOlderRunning(
    head: readonly SubagentRun[],
  ): Promise<{ runs: SubagentRun[]; gone: Set<string> }> {
    const inHead = new Set(head.map((run) => run.id));
    const runs: SubagentRun[] = [];
    const gone = new Set<string>();
    await Promise.all(
      this.snapshot.runs
        .filter((run) => run.status === 'running' && !inHead.has(run.id))
        .sort((a, b) => (this.olderReadAt.get(a.id) ?? 0) - (this.olderReadAt.get(b.id) ?? 0))
        .slice(0, MAX_OLDER_READS)
        .map(async ({ id, provider }) => {
          this.olderReads += 1;
          this.olderReadAt.set(id, this.olderReads);
          const raw = await this.api
            .readSubagentRun(this.threadId, { provider, runIdOrAlias: id })
            .catch(() => null);
          const detail = parseSubagentRunDetail(raw);
          if (detail.run) runs.push(detail.run);
          else if (detail.supported) gone.add(id);
        }),
    );
    return { runs, gone };
  }

  private set(patch: Partial<SubagentRunsSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of [...this.listeners]) listener();
  }
}
