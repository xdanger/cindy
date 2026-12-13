import type { TaskTag } from '@cindy/maker-shared';
import type {
  BuddyProfile,
  RunnerDevice,
  RunnerProjectOption,
  ThreadsResponse,
  UnifiedThread,
} from '../types';
import type { CachedRunnerAliases } from './localCache';
import { collapseWorktreeDir, extractProjectBasename } from './projectNaming';
import {
  applyLocalThreadPatch,
  applyRunnerTagCatalog,
  applySessionTags,
  expireBackoffCooldownForErrorCode,
  exportRunnerMeta,
  getRunnerProjectOptions,
  hydrateFromCache,
  invalidateRunningProgressBaseline,
  markExecutorOnline,
  peekRunnerProjectAliases,
  removeRunner,
  renameRunner,
} from './threadAggregator/hydration';
import { resolveRemotePush, type DecodedRemotePush } from './remoteEvents';
import { sortUnifiedThreads } from './threadAggregator/normalize';
import { applyRemotePush } from './threadAggregator/remotePush';
import {
  cancelInFlightSyncs,
  clearConfirmedManualUnread,
  clearThreadAggregatorContext,
  createThreadAggregatorContext,
  disposeThreadAggregatorContext,
  expireStaleErrorAttention,
  getCachedBuddies,
  getCachedSnapshot,
  recordConfirmedManualUnread,
  isErrorAttentionExpired,
  resumeErrorAttentionExpiry,
  suspendErrorAttentionExpiry,
} from './threadAggregator/state';
import { syncAllDetailed } from './threadAggregator/syncAll';
import { applyDirectoryToCache } from './threadAggregator/syncDirectory';
import type {
  AggregatorCacheHydration,
  AggregatorRunnerMetaSnapshot,
  BrowserThreadAggregatorOptions,
  LocalThreadPatch,
  SyncAllDetailedResult,
  SyncAllOptions,
  ThreadAggregatorContext,
  ThreadControllerPort,
  ThreadStatus,
} from './threadAggregator/types';

export { collapseWorktreeDir, extractProjectBasename as extractProjectName, sortUnifiedThreads };
export type {
  AggregatorCacheHydration,
  AggregatorRunnerMetaSnapshot,
  BrowserThreadAggregatorOptions,
  SyncAllDetailedResult,
  ThreadControllerPort,
};

export class BrowserThreadAggregator {
  private readonly ctx: ThreadAggregatorContext;

  constructor(
    controller: ThreadControllerPort,
    nowFn: () => number = () => Date.now(),
    options?: BrowserThreadAggregatorOptions,
  ) {
    this.ctx = createThreadAggregatorContext(controller, nowFn, options);
  }

  cancelInFlightSyncs(): void {
    cancelInFlightSyncs(this.ctx);
  }

  clear(): void {
    clearThreadAggregatorContext(this.ctx);
  }

  suspendErrorAttentionExpiry(): void {
    suspendErrorAttentionExpiry(this.ctx);
  }

  resumeErrorAttentionExpiry(): string[] {
    return resumeErrorAttentionExpiry(this.ctx);
  }

  dispose(): void {
    disposeThreadAggregatorContext(this.ctx);
  }

  isErrorAttentionExpired(threadId: string): boolean {
    return isErrorAttentionExpired(this.ctx, threadId);
  }

  expireStaleErrorAttention(): string[] {
    return expireStaleErrorAttention(this.ctx);
  }

  hydrateFromCache(input: AggregatorCacheHydration): boolean {
    return hydrateFromCache(this.ctx, input);
  }

  hasCachedData(): boolean {
    return this.ctx.cache.size > 0 || this.ctx.buddyCache.size > 0;
  }

  getCachedBuddies(executorId?: string | null): BuddyProfile[] {
    return getCachedBuddies(this.ctx, executorId);
  }

  peekRunnerProjectAliases(deviceId: string): CachedRunnerAliases | null {
    return peekRunnerProjectAliases(this.ctx, deviceId);
  }

  exportRunnerMeta(deviceId: string): {
    projectAliases?: CachedRunnerAliases;
    recentWorkdirs?: string[];
    buddies?: BuddyProfile[];
  } {
    return exportRunnerMeta(this.ctx, deviceId);
  }

  applyRemotePush(push: DecodedRemotePush): boolean;
  applyRemotePush(deviceId: string, channel: string, payload: unknown): boolean;
  applyRemotePush(
    pushOrDeviceId: DecodedRemotePush | string,
    channel?: string,
    payload?: unknown,
  ): boolean {
    return applyRemotePush(this.ctx, resolveRemotePush(pushOrDeviceId, channel, payload));
  }

  expireBackoffCooldownForErrorCode(
    errorCode: string,
    predicate?: (deviceId: string) => boolean,
  ): string[] {
    return expireBackoffCooldownForErrorCode(this.ctx, errorCode, predicate);
  }

  markExecutorOnline(
    deviceId: string,
    online: boolean,
    opts?: { becameConnectable?: boolean; remoteControlDisabled?: boolean },
  ): void {
    markExecutorOnline(this.ctx, deviceId, online, opts);
  }

  applyDirectoryRunners(runners: readonly RunnerDevice[], directoryComplete: boolean): void {
    applyDirectoryToCache(this.ctx, runners, directoryComplete);
  }

  invalidateRunningProgressBaseline(deviceId?: string): void {
    invalidateRunningProgressBaseline(this.ctx, deviceId);
  }

  getRunnerCooldownOverrideEpoch(): number {
    return this.ctx.runnerCooldownOverrideEpoch;
  }

  getActivityPushSeq(): number {
    return this.ctx.activityPushSeq;
  }

  recordManualUnread(
    threadId: string,
    completionToken?: string,
    seqBeforeRpc?: number,
  ): void {
    recordConfirmedManualUnread(this.ctx, threadId, completionToken, seqBeforeRpc);
  }

  clearManualUnread(threadId: string, expectedCompletionToken?: string | null): void {
    clearConfirmedManualUnread(this.ctx, threadId, expectedCompletionToken);
  }

  getConfirmedManualUnreadToken(threadId: string): string | undefined {
    const token = this.ctx.confirmedManualUnreadByThread.get(threadId);
    return token ? token : undefined;
  }

  getCachedThread(threadId: string): UnifiedThread | undefined {
    return this.ctx.cache.get(threadId);
  }

  getThreadLivePatchSeq(threadId: string): number {
    return this.ctx.liveSessionPatches.get(threadId)?.seq ?? 0;
  }

  getCachedSnapshot(status: ThreadStatus = 'active', executorId?: string | null): UnifiedThread[] {
    return getCachedSnapshot(this.ctx, status, executorId);
  }

  async syncAll(opts: SyncAllOptions = {}): Promise<ThreadsResponse> {
    return (await this.syncAllDetailed(opts)).response;
  }

  syncAllDetailed(opts: SyncAllOptions = {}): Promise<SyncAllDetailedResult> {
    return syncAllDetailed(this.ctx, opts);
  }

  renameRunner(deviceId: string, name: string): void {
    renameRunner(this.ctx, deviceId, name);
  }

  removeRunner(deviceId: string): void {
    removeRunner(this.ctx, deviceId);
  }

  applyLocalThreadPatch(threadId: string, patch: LocalThreadPatch): UnifiedThread | null {
    return applyLocalThreadPatch(this.ctx, threadId, patch);
  }

  applyRunnerTagCatalog(deviceId: string, catalog: readonly TaskTag[]): boolean {
    return applyRunnerTagCatalog(this.ctx, deviceId, catalog);
  }

  applySessionTags(threadId: string, tags: readonly TaskTag[]): boolean {
    return applySessionTags(this.ctx, threadId, tags);
  }

  getRunnerProjectOptions(
    deviceId: string,
    extraWorkdirs: readonly string[] = [],
  ): RunnerProjectOption[] {
    return getRunnerProjectOptions(this.ctx, deviceId, extraWorkdirs);
  }
}
