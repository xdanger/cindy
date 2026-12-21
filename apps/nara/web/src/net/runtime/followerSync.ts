import { PR_REFS_CHANGED_CHANNEL, PR_STATUS_CHANGED_CHANNEL } from '@cindy/device-link';
import { buddyAvatarCache } from '../avatarCache';
import type { BrowserRuntimeContext } from './context';
import { sanitizePendingCreationsForBroadcast } from './helpers';
import { invalidateAccountStores } from '../../scopedStorage';
import {
  cloneExecutorComposerPrefs,
  resolveAuthCacheScope,
  type CachedComposerModelPref,
} from '../localCache';
import type { FullSyncStatePayload, NaraRuntimeEvent } from '../runtimeContract';
import { markHostTurnPushAccepted, readRemotePush } from '../remoteEvents';
import { threadDraftSync } from '../../draftSync';
import { newThreadDraftStore } from '../../newThreadDraftStore';
import { clearRichAnswerViewState } from '../../richAnswerStore';
import {
  clearThreadPrStatusCache,
  extractDataOwnerIdFromScope,
  observePrPushRuntimeEvent,
  observePrReadRuntimeEvent,
  runWhileSuppressingPrReadEvent,
  setPrPushAuthScope,
} from '../../threadPrStatusCache';
import { draftCloudSocket } from '../../draftCloudSocket';
import { applyTurnCostPatchToMessages } from '../../transcriptModel';
import { unwrapMessages } from '../../messageOrder';
import { replaceWithSettledRow, type PendingThreadCreation } from '../../pendingThreadCreation';
import {
  evictSlashCommandCacheForDevice,
  notifySlashCommandReconnect,
  resetSlashCommandCache,
} from '../../slashCommands';
import { observeThreadUsageRuntimeEvent, resetThreadUsageCache } from '../../threadUsageCache';
import type { AppStateResponse, RunnerDevice } from '../../types';

export async function syncFromLeader(runtime: BrowserRuntimeContext, reason: string, expectedLeaderTabId?: string | null): Promise<AppStateResponse | null> {
  if (runtime.tabLeader.isLegacyLeader()) {
    await runtime.tabLeader.claimFromLegacy().catch(() => undefined);
    return null;
  }
  if (!runtime.isFollowerProxy()) return null;
  const startInvalidationGen = runtime.authInvalidationGen;
  const startScopeGen = runtime.scopeGeneration;
  const startMediaScopeGen = runtime.mediaScopeGeneration;
  let resolvedLeaderId = expectedLeaderTabId ?? runtime.tabLeader.getLeaderTabId();
  let prevObservedElectedId = runtime.tabLeader.getLeaderTabId();
  let leaderDeparted = false;
  const unsubLeaderWatch = runtime.tabLeader.onLeaderChange((nextLeaderId) => {
    const departingId = prevObservedElectedId;
    prevObservedElectedId = nextLeaderId;
    if (!resolvedLeaderId || nextLeaderId === resolvedLeaderId) return;
    if (nextLeaderId !== null || departingId === resolvedLeaderId) {
      leaderDeparted = true;
    }
  });
  const preSyncSeqs = runtime.liveThreads.snapshotEventSeqs();
  const preSyncIssueSeq = runtime.remoteIssueSeq;
  const preSyncControllerSeq = runtime.remoteControllerSeq;
  let runnersReplaceSeqBaseline = runtime.cachedRunnersReplaceSeq;
  let runnersPatchSeqBaseline = runtime.cachedRunnersVersion;
  let pendingCreationsVersionBaseline = runtime.pendingCreationsVersion;
  runtime.activeFullSyncCount += 1;
  try {
    const full = await runtime.tabHub.callRpc('getFullSyncState', [], {
      timeoutMs: 12_000,
      onLeaderResolved: (info) => {
        if (info.leaderTabId) {
          resolvedLeaderId = info.leaderTabId;
        }
      },
    });
    const effectiveLeaderId = resolvedLeaderId ?? runtime.tabLeader.getLeaderTabId();
    const currentLeaderIdAfterRpc = runtime.tabLeader.getLeaderTabId();
    if (
      !runtime.isFollowerProxy() ||
      leaderDeparted ||
      runtime.authInvalidationGen !== startInvalidationGen ||
      (effectiveLeaderId && currentLeaderIdAfterRpc && currentLeaderIdAfterRpc !== effectiveLeaderId)
    ) {
      if (
        runtime.isFollowerProxy() &&
        !leaderDeparted &&
        runtime.authInvalidationGen === startInvalidationGen &&
        effectiveLeaderId &&
        currentLeaderIdAfterRpc &&
        currentLeaderIdAfterRpc !== effectiveLeaderId
      ) {
        runtime.pendingLeaderSyncTabId = effectiveLeaderId;
      }
      return null;
    }
    const nextScope = full.state.auth.authenticated
      ? resolveAuthCacheScope(full.state.auth)
      : null;
    if (runtime.mediaScopeGeneration !== startMediaScopeGen && runtime.activeMediaScope !== nextScope) {
      return null;
    }
    let switchedScope = false;
    let earlyEmittedState = false;
    let resolvedOverflowRecovery = false;
    if (full.state.auth.authenticated) {
      if (
        nextScope &&
        (nextScope !== runtime.activeScope ||
          nextScope !== runtime.activeMediaScope ||
          runtime.pendingScopeActivation?.scope === nextScope)
      ) {
        switchedScope = nextScope !== runtime.activeScope;
        const activationPromise = runtime.activateScope(nextScope);
        if (switchedScope) {
          if (Array.isArray(full.cachedRunners) && full.cachedRunners.length > 0) {
            runtime.cachedRunners = full.cachedRunners.map((r) => ({ ...r }));
          }
          runnersReplaceSeqBaseline = runtime.cachedRunnersReplaceSeq;
          runnersPatchSeqBaseline = runtime.cachedRunnersVersion;
          runtime.mirroredPendingCreations = { ...(full.pendingCreations ?? {}) };
          pendingCreationsVersionBaseline = runtime.pendingCreationsVersion;
          if (full.scopePrefs && !runtime.scopePrefsTouched) {
            runtime.cachedScopePrefs = { ...full.scopePrefs };
          }
          if (Array.isArray(full.executorPrefs)) {
            for (const [deviceId, prefs] of full.executorPrefs) {
              if (!runtime.executorPrefsTouched.has(deviceId)) {
                runtime.cachedExecutorPrefs.set(deviceId, cloneExecutorComposerPrefs(prefs));
              }
            }
          }
          const earlyState = mergePendingRemoteState(runtime, full.state, {
            preSyncIssueSeq,
            preSyncControllerSeq,
            startLeaderId: effectiveLeaderId,
            startInvalidationGen,
            fullScope: nextScope,
          });
          runtime.mirroredAppState = earlyState;
          runtime.mirroredAppStateLeaderTabId = effectiveLeaderId;
          if (runtime.overflowRecoveryLeaderTabId === effectiveLeaderId) {
            runtime.overflowRecoveryLeaderTabId = null;
            runtime.clearOverflowRecoveryRetry(true);
            resolvedOverflowRecovery = true;
          }
          earlyEmittedState = true;
          runtime.emitLocal({ type: 'auth', data: earlyState.auth });
          runtime.emitLocal({ type: 'status', data: earlyState.controller });
          runtime.emitLocal({
            type: 'pending-creations',
            data: {
              senderTabId: '__leader-sync__',
              snapshot: { ...runtime.mirroredPendingCreations },
            },
          });
        } else if (runtime.overflowRecoveryLeaderTabId === effectiveLeaderId) {
          runtime.overflowRecoveryLeaderTabId = null;
          runtime.clearOverflowRecoveryRetry(true);
          resolvedOverflowRecovery = true;
        }
        const activated = await activationPromise;
        if (!activated) {
          return null;
        }
      } else if (runtime.overflowRecoveryLeaderTabId === effectiveLeaderId) {
        runtime.overflowRecoveryLeaderTabId = null;
        runtime.clearOverflowRecoveryRetry(true);
        resolvedOverflowRecovery = true;
      }
      const currentLeaderIdAfterActivate = runtime.tabLeader.getLeaderTabId();
      if (
        !runtime.isFollowerProxy() ||
        leaderDeparted ||
        runtime.authInvalidationGen !== startInvalidationGen ||
        (effectiveLeaderId &&
          currentLeaderIdAfterActivate &&
          currentLeaderIdAfterActivate !== effectiveLeaderId) ||
        (nextScope && (runtime.activeScope !== nextScope || runtime.activeMediaScope !== nextScope))
      ) {
        if (
          runtime.isFollowerProxy() &&
          !leaderDeparted &&
          runtime.authInvalidationGen === startInvalidationGen &&
          effectiveLeaderId &&
          currentLeaderIdAfterActivate &&
          currentLeaderIdAfterActivate !== effectiveLeaderId
        ) {
          runtime.pendingLeaderSyncTabId = effectiveLeaderId;
        }
        return null;
      }
    } else {
      const prevScope = runtime.activeScope;
      const prevMediaScope = runtime.activeMediaScope;
      const prevRegion = prevScope ? prevScope.split(':')[0] : runtime.auth.getRegion();
      const prevMediaRegion = prevMediaScope ? prevMediaScope.split(':')[0] : prevRegion;
      const sameRegion =
        (!prevScope || prevRegion === full.state.auth.region) &&
        (!prevMediaScope || prevMediaRegion === full.state.auth.region);
      runtime.authInvalidationGen += 1;
      runtime.auth.syncRegionFromStorage(
        full.state.auth.region,
        full.state.auth.skipSessionRestore ? { skipSessionRestore: true } : undefined,
      );
      const definitiveLogout = !runtime.auth.hasPersistedSession();
      if (definitiveLogout || !sameRegion) {
        runtime.latestRemoteIssue = null;
        runtime.latestRemoteController = null;
        resetSlashCommandCache();
        resetThreadUsageCache();
        switchedScope = prevScope !== null;
        runtime.scopeGeneration += 1;
        runtime.activeScope = null;
        runtime.hydrationPromise = null;
        if (prevScope) {
          runtime.tabHub.clearAccountScopedSubscriptions();
        }
        runtime.aggregator.clear();
        runtime.clearMemoryCaches();
        clearThreadPrStatusCache();
        draftCloudSocket.disconnect();
        if (definitiveLogout && runtime.auth.getState().authenticated) {
          runtime.auth.clearLocalSession();
        }
      } else {
        setPrPushAuthScope(null);
      }
      if (runtime.overflowRecoveryLeaderTabId === effectiveLeaderId) {
        runtime.overflowRecoveryLeaderTabId = null;
        runtime.clearOverflowRecoveryRetry(true);
        resolvedOverflowRecovery = true;
      }
    }
    const baselineSeqs =
      switchedScope || runtime.scopeGeneration !== startScopeGen
        ? new Map<string, number>()
        : preSyncSeqs;
    const fullScope = resolveAuthCacheScope(full.state.auth);
    applyFullSyncState(
      runtime,
      full,
      baselineSeqs,
      {
        preSyncIssueSeq,
        preSyncControllerSeq,
        startLeaderId: effectiveLeaderId,
        startInvalidationGen,
        fullScope,
      },
      {
        expectedRunnersReplaceSeq: runnersReplaceSeqBaseline,
        expectedRunnersPatchSeq: runnersPatchSeqBaseline,
        expectedPendingCreationsVersion: pendingCreationsVersionBaseline,
      },
    );
    if (effectiveLeaderId && runtime.pendingLeaderSyncTabId === effectiveLeaderId) {
      runtime.pendingLeaderSyncTabId = null;
    }
    if (runtime.overflowRecoveryLeaderTabId === effectiveLeaderId) {
      runtime.overflowRecoveryLeaderTabId = null;
      runtime.clearOverflowRecoveryRetry(true);
      resolvedOverflowRecovery = true;
    }
    const appliedState = runtime.mirroredAppState ?? full.state;
    if (!earlyEmittedState) {
      runtime.emitLocal({ type: 'auth', data: appliedState.auth });
      runtime.emitLocal({ type: 'status', data: appliedState.controller });
      const leaderPendingSnapshotSeq = effectiveLeaderId
        ? (runtime.pendingCreationsSnapshotSeqByLeader.get(effectiveLeaderId) ?? 0)
        : runtime.pendingCreationsSnapshotSeq;
      if (leaderPendingSnapshotSeq <= pendingCreationsVersionBaseline) {
        runtime.emitLocal({
          type: 'pending-creations',
          data: { senderTabId: '__leader-sync__', snapshot: { ...runtime.mirroredPendingCreations } },
        });
      }
    }
    const shouldEmitOverflowRefresh =
      reason === 'leader-buffer-overflow' || resolvedOverflowRecovery;
    if (
      appliedState.auth.authenticated &&
      (appliedState.controller.status !== 'online' || shouldEmitOverflowRefresh)
    ) {
      runtime.emitLocal({
        type: 'threads-changed',
        data: { reason: shouldEmitOverflowRefresh ? 'leader-buffer-overflow' : reason },
      });
    }
    return appliedState;
  } catch {
    return null;
  } finally {
    unsubLeaderWatch();
    runtime.activeFullSyncCount = Math.max(0, runtime.activeFullSyncCount - 1);
    if (runtime.activeFullSyncCount === 0) {
      runtime.pendingRunnerPatches.clear();
      runtime.pendingCreationOps.clear();
    }
  }
}

export function triggerScopeMismatchSync(runtime: BrowserRuntimeContext): void {
  if (!runtime.isFollowerProxy() || runtime.scopeMismatchSyncInFlight) return;
  const work = runtime.syncFromLeader('scope-mismatch').finally(() => {
    if (runtime.scopeMismatchSyncInFlight === work) {
      runtime.scopeMismatchSyncInFlight = null;
    }
  });
  runtime.scopeMismatchSyncInFlight = work;
}

export function clearOverflowRecoveryRetry(runtime: BrowserRuntimeContext, resetAttempt = false): void {
  if (runtime.overflowRecoveryRetryTimer !== null) {
    clearTimeout(runtime.overflowRecoveryRetryTimer);
    runtime.overflowRecoveryRetryTimer = null;
  }
  if (resetAttempt) {
    runtime.overflowRecoveryRetryAttempt = 0;
  }
}

export async function runOverflowRecoverySync(runtime: BrowserRuntimeContext, leaderTabId: string): Promise<void> {
  if (runtime.overflowRecoverySyncInFlight) return;
  runtime.clearOverflowRecoveryRetry(false);
  runtime.overflowRecoverySyncInFlight = true;
  let res: AppStateResponse | null = null;
  try {
    res = await runtime.syncFromLeader('leader-buffer-overflow', leaderTabId);
  } finally {
    runtime.overflowRecoverySyncInFlight = false;
  }
  if (
    res !== null ||
    runtime.disposed ||
    !runtime.isFollowerProxy() ||
    runtime.overflowRecoveryLeaderTabId !== leaderTabId ||
    runtime.tabLeader.getLeaderTabId() !== leaderTabId
  ) {
    return;
  }
  const delays = [1_000, 2_000, 4_000, 8_000, 15_000];
  if (runtime.overflowRecoveryRetryAttempt >= delays.length) {
    return;
  }
  const delayMs = delays[runtime.overflowRecoveryRetryAttempt]!;
  runtime.overflowRecoveryRetryAttempt += 1;
  runtime.overflowRecoveryRetryTimer = setTimeout(() => {
    runtime.overflowRecoveryRetryTimer = null;
    if (
      runtime.disposed ||
      !runtime.isFollowerProxy() ||
      runtime.overflowRecoveryLeaderTabId !== leaderTabId ||
      runtime.tabLeader.getLeaderTabId() !== leaderTabId
    ) {
      return;
    }
    void runtime.runOverflowRecoverySync(leaderTabId);
  }, delayMs);
}

export async function verifyPreUpgradeLeaderScope(
  runtime: BrowserRuntimeContext,
  startGen: number,
  startScope: string | null,
  expectedLeaderTabId: string | null,
  preRpcMirroredLeaderId: string | null,
  preRpcMirroredScope: string | null,
  hasLeaderChanged: () => boolean,
): Promise<boolean> {
  if (
    !expectedLeaderTabId ||
    hasLeaderChanged() ||
    !runtime.isFollowerProxy() ||
    runtime.tabHub.hasCrossedAccountBoundary() ||
    runtime.tabLeader.getLeaderTabId() !== expectedLeaderTabId
  ) {
    return false;
  }
  if (preRpcMirroredLeaderId !== expectedLeaderTabId || preRpcMirroredScope !== startScope) {
    runtime.triggerScopeMismatchSync();
    return false;
  }
  try {
    let verifiedLeaderTabId: string | null = null;
    const full = await runtime.tabHub.callRpc('getFullSyncState', [], {
      timeoutMs: 5_000,
      onLeaderResolved: ({ leaderTabId }) => {
        verifiedLeaderTabId = leaderTabId;
      },
    });
    if (
      hasLeaderChanged() ||
      verifiedLeaderTabId !== expectedLeaderTabId ||
      runtime.tabLeader.getLeaderTabId() !== expectedLeaderTabId ||
      runtime.scopeGeneration !== startGen ||
      (runtime.activeScope ?? runtime.getCurrentScope()) !== startScope ||
      runtime.tabHub.hasCrossedAccountBoundary()
    ) {
      return false;
    }
    const leaderScope = full?.state?.auth?.authenticated
      ? resolveAuthCacheScope(full.state.auth)
      : null;
    if (leaderScope !== startScope) {
      runtime.triggerScopeMismatchSync();
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function mergePendingRemoteState(
  runtime: BrowserRuntimeContext,
  state: AppStateResponse,
  syncCtx?: {
        preSyncIssueSeq: number;
        preSyncControllerSeq: number;
        startLeaderId: string | null;
        startInvalidationGen: number;
        fullScope: string | null;
      },
): AppStateResponse {
  let nextState = state;
  const pendingController = runtime.latestRemoteController;
  if (
    syncCtx &&
    pendingController &&
    pendingController.seq > syncCtx.preSyncControllerSeq &&
    pendingController.leaderTabId === syncCtx.startLeaderId &&
    pendingController.authInvalidationGen === syncCtx.startInvalidationGen &&
    (pendingController.scope === null || pendingController.scope === syncCtx.fullScope)
  ) {
    nextState = {
      ...nextState,
      controller: pendingController.controller,
    };
  }
  const pendingIssue = runtime.latestRemoteIssue;
  if (
    syncCtx &&
    pendingIssue &&
    pendingIssue.seq > syncCtx.preSyncIssueSeq &&
    pendingIssue.leaderTabId === syncCtx.startLeaderId &&
    pendingIssue.authInvalidationGen === syncCtx.startInvalidationGen &&
    (pendingIssue.scope === null || pendingIssue.scope === syncCtx.fullScope)
  ) {
    nextState = {
      ...nextState,
      controller: {
        ...nextState.controller,
        issue: pendingIssue.issue,
      },
    };
  }
  return nextState;
}

function applyFullSyncState(
  runtime: BrowserRuntimeContext,
  full: FullSyncStatePayload,
  baselineSeqs?: ReadonlyMap<string, number>,
  issueSync?: {
        preSyncIssueSeq: number;
        preSyncControllerSeq: number;
        startLeaderId: string | null;
        startInvalidationGen: number;
        fullScope: string | null;
      },
  opts?: {
        expectedRunnersReplaceSeq?: number;
        expectedRunnersPatchSeq?: number;
        expectedPendingCreationsVersion?: number;
      },
): void {
  const nextState = mergePendingRemoteState(runtime, full.state, issueSync);
  runtime.mirroredAppState = nextState;
  if (issueSync) {
    runtime.mirroredAppStateLeaderTabId = issueSync.startLeaderId;
  }
  runtime.liveThreads.hydrateAll(full.liveSnapshots ?? [], {
    baselineSeqs,
    hostTurns: full.hostTurns,
  });
  runtime.mirroredDeviceConfigs.clear();
  for (const [deviceId, snap] of full.deviceConfigs ?? []) {
    runtime.mirroredDeviceConfigs.set(deviceId, snap);
  }
  const syncLeaderKey = issueSync?.startLeaderId ?? null;
  const pendingSnapshotSeq = syncLeaderKey
    ? (runtime.pendingCreationsSnapshotSeqByLeader.get(syncLeaderKey) ?? 0)
    : runtime.pendingCreationsSnapshotSeq;
  if (
    opts?.expectedPendingCreationsVersion === undefined ||
    pendingSnapshotSeq <= opts.expectedPendingCreationsVersion
  ) {
    const mergedPending = { ...(full.pendingCreations ?? {}) };
    if (opts?.expectedPendingCreationsVersion !== undefined) {
      const baseline = opts.expectedPendingCreationsVersion;
      const opsToReplay: Array<[string, { seq: number; entry: PendingThreadCreation | null }]> =
        [];
      const localOps = runtime.pendingCreationOps.get('__local__');
      if (localOps) {
        for (const pair of localOps.entries()) {
          if (pair[1].seq > baseline) opsToReplay.push(pair);
        }
      }
      const leaderCreationOps = syncLeaderKey
        ? runtime.pendingCreationOps.get(syncLeaderKey)
        : undefined;
      if (leaderCreationOps) {
        for (const pair of leaderCreationOps.entries()) {
          if (pair[1].seq > baseline) opsToReplay.push(pair);
        }
      }
      opsToReplay.sort((a, b) => a[1].seq - b[1].seq);
      for (const [id, op] of opsToReplay) {
        if (op.entry === null) {
          delete mergedPending[id];
        } else {
          mergedPending[id] = op.entry;
        }
      }
    }
    runtime.mirroredPendingCreations = mergedPending;
  }
  const runnersReplaceSeq = syncLeaderKey
    ? (runtime.cachedRunnersReplaceSeqByLeader.get(syncLeaderKey) ?? 0)
    : runtime.cachedRunnersReplaceSeq;
  if (
    Array.isArray(full.cachedRunners) &&
    full.cachedRunners.length > 0 &&
    (opts?.expectedRunnersReplaceSeq === undefined ||
      runnersReplaceSeq <= opts.expectedRunnersReplaceSeq)
  ) {
    let nextRunners = full.cachedRunners.map((r) => ({ ...r }));
    const leaderRunnerPatches = syncLeaderKey
      ? runtime.pendingRunnerPatches.get(syncLeaderKey)
      : undefined;
    if (opts?.expectedRunnersPatchSeq !== undefined && leaderRunnerPatches) {
      const baseline = opts.expectedRunnersPatchSeq;
      const removedIds = new Set<string>();
      for (const [deviceId, patch] of leaderRunnerPatches.entries()) {
        if (
          patch.removedSeq !== undefined &&
          patch.removedSeq > baseline &&
          !(patch.snapshot && patch.snapshot.seq > patch.removedSeq)
        ) {
          removedIds.add(deviceId);
        }
      }
      if (removedIds.size > 0) {
        nextRunners = nextRunners.filter((r) => !removedIds.has(r.deviceId));
      }
      const byId = new Map<string, RunnerDevice>(nextRunners.map((r) => [r.deviceId, r]));
      for (const [deviceId, patch] of leaderRunnerPatches.entries()) {
        if (removedIds.has(deviceId)) continue;
        if (patch.snapshot && patch.snapshot.seq > baseline) {
          byId.set(deviceId, { ...patch.snapshot.runner });
        }
      }
      nextRunners = [...byId.values()].map((r) => {
        const patch = leaderRunnerPatches.get(r.deviceId);
        if (!patch) return r;
        let updated = r;
        const snapSeq = patch.snapshot && patch.snapshot.seq > baseline ? patch.snapshot.seq : baseline;
        if (patch.renamed && patch.renamed.seq > snapSeq) {
          updated = { ...updated, name: patch.renamed.name };
        }
        if (patch.presence && patch.presence.seq > snapSeq) {
          updated = {
            ...updated,
            online: patch.presence.online,
            remoteControlEnabled:
              patch.presence.remoteControlEnabled !== undefined
                ? patch.presence.remoteControlEnabled
                : updated.remoteControlEnabled,
            busy: patch.presence.busy !== undefined ? patch.presence.busy : updated.busy,
            rttMs: patch.presence.online ? updated.rttMs : null,
          };
        }
        if (patch.linkClosedSeq !== undefined && patch.linkClosedSeq > snapSeq) {
          updated = { ...updated, linked: false, rttMs: null };
        }
        return updated;
      });
    }
    runtime.cachedRunners = nextRunners;
  }
  if (full.scopePrefs && !runtime.scopePrefsTouched) {
    runtime.cachedScopePrefs = { ...full.scopePrefs };
  }
  if (Array.isArray(full.executorPrefs)) {
    for (const [deviceId, prefs] of full.executorPrefs) {
      if (!runtime.executorPrefsTouched.has(deviceId)) {
        runtime.cachedExecutorPrefs.set(deviceId, cloneExecutorComposerPrefs(prefs));
      }
    }
  }
}

export function getPendingRunnerPatchesForLeader(runtime: BrowserRuntimeContext, leaderTabId: string | null) {
  const key = leaderTabId ?? '__unknown__';
  let map = runtime.pendingRunnerPatches.get(key);
  if (!map) {
    map = new Map();
    runtime.pendingRunnerPatches.set(key, map);
  }
  return map;
}

function getPendingCreationOpsForLeader(runtime: BrowserRuntimeContext, leaderTabId: string | null) {
  const key = leaderTabId ?? '__unknown__';
  let map = runtime.pendingCreationOps.get(key);
  if (!map) {
    map = new Map();
    runtime.pendingCreationOps.set(key, map);
  }
  return map;
}

export function handleRemoteHubEvent(
  runtime: BrowserRuntimeContext,
  ev: NaraRuntimeEvent,
  meta?:
        | string
        | {
            fromLeaderTabId: string;
            hasAccountScope?: boolean;
            accountScope?: string | null;
            isReplay?: boolean;
          },
): void {
  const fromLeaderTabId = typeof meta === 'string' ? meta : meta?.fromLeaderTabId;
  const hasAccountScope = typeof meta === 'object' && meta?.hasAccountScope === true;
  const eventAccountScope = hasAccountScope ? (meta.accountScope ?? null) : null;
  const isReplay = typeof meta === 'object' && meta?.isReplay === true;
  const electedLeaderId = runtime.tabLeader.getLeaderTabId();
  if (fromLeaderTabId && electedLeaderId && fromLeaderTabId !== electedLeaderId) {
    return;
  }
  const eventLeaderTabId = fromLeaderTabId ?? electedLeaderId;
  if (ev.type !== 'auth') {
    if (runtime.overflowRecoveryLeaderTabId !== null) {
      if (
        runtime.overflowRecoveryRetryTimer === null &&
        !runtime.overflowRecoverySyncInFlight &&
        runtime.isFollowerProxy() &&
        eventLeaderTabId &&
        eventLeaderTabId === runtime.overflowRecoveryLeaderTabId
      ) {
        runtime.overflowRecoveryRetryAttempt = 0;
        void runtime.runOverflowRecoverySync(eventLeaderTabId);
      }
      return;
    }
    if (hasAccountScope) {
      const localScope = runtime.activeScope ?? runtime.getCurrentScope();
      if (eventAccountScope !== localScope) {
        runtime.triggerScopeMismatchSync();
        return;
      }
    } else if (isReplay || runtime.tabHub.hasCrossedAccountBoundary()) {
      if (isReplay) {
        runtime.triggerScopeMismatchSync();
      }
      return;
    }
  } else if (runtime.overflowRecoveryLeaderTabId !== null) {
    const nextAuthScope = ev.data.authenticated ? resolveAuthCacheScope(ev.data) : null;
    const prevScope = runtime.activeScope ?? runtime.getCurrentScope();
    if (nextAuthScope !== prevScope) {
      runtime.overflowRecoveryLeaderTabId = null;
      runtime.clearOverflowRecoveryRetry(true);
    }
  }
  if (ev.type === 'auth') {
    const prevScope = runtime.activeScope;
    if (runtime.mirroredAppState) {
      runtime.mirroredAppState = { ...runtime.mirroredAppState, auth: ev.data };
      if (eventLeaderTabId) {
        runtime.mirroredAppStateLeaderTabId = eventLeaderTabId;
      }
    }
    if (ev.data.authenticated) {
      const nextScope = resolveAuthCacheScope(ev.data);
      if (nextScope && (nextScope !== runtime.activeScope || nextScope !== runtime.activeMediaScope)) {
        runtime.latestRemoteIssue = null;
        runtime.latestRemoteController = null;
        resetSlashCommandCache();
        resetThreadUsageCache();
        void runtime.activateScope(nextScope);
      }
    } else {
      const prevRegion = prevScope ? prevScope.split(':')[0] : runtime.auth.getRegion();
      const prevMediaScope = runtime.activeMediaScope;
      const prevMediaRegion = prevMediaScope ? prevMediaScope.split(':')[0] : prevRegion;
      const sameRegion =
        (!prevScope || prevRegion === ev.data.region) &&
        (!prevMediaScope || prevMediaRegion === ev.data.region);
      const sameAccount = !prevScope || prevMediaScope === null || prevMediaScope === prevScope;
      runtime.latestRemoteIssue = null;
      runtime.latestRemoteController = null;
      resetSlashCommandCache();
      resetThreadUsageCache();
      runtime.authInvalidationGen += 1;
      runtime.auth.syncRegionFromStorage(
        ev.data.region,
        ev.data.skipSessionRestore ? { skipSessionRestore: true } : undefined,
      );
      const definitiveLogout = !runtime.auth.hasPersistedSession();
      if (definitiveLogout || !sameRegion) {
        const nextMirrored = runtime.mirroredAppState;
        runtime.scopeGeneration += 1;
        runtime.activeScope = null;
        runtime.hydrationPromise = null;
        runtime.tabHub.clearAccountScopedSubscriptions({ markBoundary: Boolean(prevScope) });
        runtime.aggregator.clear();
        runtime.clearMemoryCaches();
        clearThreadPrStatusCache();
        draftCloudSocket.disconnect();
        if (definitiveLogout && sameRegion && sameAccount && prevScope) {
          threadDraftSync.clearScope(prevScope);
          newThreadDraftStore.clearScope(prevScope);
          invalidateAccountStores(prevScope);
          clearRichAnswerViewState();
          void runtime.localCache.purgeScopeFromStorage(
            prevScope,
            () => !runtime.auth.hasPersistedSession() && runtime.activeScope !== prevScope,
          );
        }
        if (definitiveLogout && runtime.auth.getState().authenticated) {
          runtime.auth.clearLocalSession();
          if (nextMirrored) {
            runtime.mirroredAppState = nextMirrored;
          }
        }
      } else {
        setPrPushAuthScope(null);
      }
    }
  } else if (ev.type === 'status') {
    if (ev.data && typeof ev.data === 'object') {
      const nextController = ev.data as AppStateResponse['controller'];
      if (nextController.status !== 'online') {
        resetSlashCommandCache();
      } else {
        notifySlashCommandReconnect();
      }
      runtime.remoteControllerSeq += 1;
      runtime.latestRemoteController = {
        seq: runtime.remoteControllerSeq,
        leaderTabId: eventLeaderTabId,
        authInvalidationGen: runtime.authInvalidationGen,
        scope: runtime.activeScope,
        controller: nextController,
      };
      runtime.remoteIssueSeq += 1;
      runtime.latestRemoteIssue = {
        seq: runtime.remoteIssueSeq,
        leaderTabId: eventLeaderTabId,
        authInvalidationGen: runtime.authInvalidationGen,
        scope: runtime.activeScope,
        issue: nextController.issue ?? null,
      };
      if (runtime.mirroredAppState) {
        runtime.mirroredAppState = {
          ...runtime.mirroredAppState,
          controller: nextController,
        };
      }
    }
  } else if (ev.type === 'issue') {
    const nextIssue =
      ev.data &&
      typeof ev.data === 'object' &&
      typeof (ev.data as { kind?: unknown }).kind === 'string'
        ? {
            kind: (ev.data as { kind: string }).kind,
            ...(typeof (ev.data as { detail?: unknown }).detail === 'string'
              ? { detail: (ev.data as { detail: string }).detail }
              : {}),
          }
        : null;
    runtime.remoteIssueSeq += 1;
    runtime.latestRemoteIssue = {
      seq: runtime.remoteIssueSeq,
      leaderTabId: eventLeaderTabId,
      authInvalidationGen: runtime.authInvalidationGen,
      scope: runtime.activeScope,
      issue: nextIssue,
    };
    if (runtime.mirroredAppState?.controller) {
      runtime.mirroredAppState = {
        ...runtime.mirroredAppState,
        controller: { ...runtime.mirroredAppState.controller, issue: nextIssue },
      };
    }
  } else if (ev.type === 'presence' && ev.data && typeof ev.data === 'object') {
    const snap = ev.data as {
      deviceId?: string;
      online?: boolean;
      remoteControlEnabled?: boolean;
      becameConnectable?: boolean;
      appVersion?: string;
      busy?: boolean;
    };
    if (snap.deviceId) {
      const prevRunner = runtime.cachedRunners.find((r) => r.deviceId === snap.deviceId);
      const prevVersion = prevRunner?.appVersion?.trim() || null;
      const nextVersion = typeof snap.appVersion === 'string' && snap.appVersion.trim() ? snap.appVersion.trim() : null;
      const connectable = Boolean(snap.online && snap.remoteControlEnabled);
      const versionChanged =
        prevVersion !== null && nextVersion !== null && prevVersion !== nextVersion;
      if (!connectable || snap.becameConnectable || versionChanged) {
        evictSlashCommandCacheForDevice(snap.deviceId, {
          bumpGeneration: !connectable || versionChanged,
          shouldRefetch: Boolean(connectable && (snap.becameConnectable || versionChanged)),
        });
      }
      const seq = ++runtime.cachedRunnersVersion;
      if (runtime.activeFullSyncCount > 0) {
        const leaderPatches = runtime.getPendingRunnerPatchesForLeader(eventLeaderTabId);
        const prevPatch = leaderPatches.get(snap.deviceId) ?? {};
        leaderPatches.set(snap.deviceId, {
          ...prevPatch,
          presence: {
            seq,
            online: Boolean(snap.online),
            ...(typeof snap.remoteControlEnabled === 'boolean'
              ? { remoteControlEnabled: snap.remoteControlEnabled }
              : {}),
            ...(typeof snap.busy === 'boolean' ? { busy: snap.busy } : {}),
          },
        });
      }
      runtime.cachedRunners = runtime.cachedRunners.map((r) =>
        r.deviceId === snap.deviceId
          ? {
              ...r,
              online: Boolean(snap.online),
              remoteControlEnabled:
                typeof snap.remoteControlEnabled === 'boolean'
                  ? snap.remoteControlEnabled
                  : r.remoteControlEnabled,
              busy: typeof snap.busy === 'boolean' ? snap.busy : r.busy,
              ...(nextVersion ? { appVersion: nextVersion } : {}),
              rttMs: snap.online ? r.rttMs : null,
            }
          : r,
      );
    }
  } else if (ev.type === 'link-closed' && ev.data && typeof ev.data === 'object') {
    const closedDeviceId = (ev.data as { deviceId?: unknown }).deviceId;
    if (typeof closedDeviceId === 'string' && closedDeviceId) {
      evictSlashCommandCacheForDevice(closedDeviceId, {
        bumpGeneration: true,
        shouldRefetch: false,
      });
      const seq = ++runtime.cachedRunnersVersion;
      if (runtime.activeFullSyncCount > 0) {
        const leaderPatches = runtime.getPendingRunnerPatchesForLeader(eventLeaderTabId);
        const prevPatch = leaderPatches.get(closedDeviceId) ?? {};
        leaderPatches.set(closedDeviceId, { ...prevPatch, linkClosedSeq: seq });
      }
      runtime.cachedRunners = runtime.cachedRunners.map((r) =>
        r.deviceId === closedDeviceId ? { ...r, linked: false, rttMs: null } : r,
      );
    }
  } else if (ev.type === 'link-accept' && ev.data && typeof ev.data === 'object') {
    const acceptedDeviceId = (ev.data as { deviceId?: unknown }).deviceId;
    if (typeof acceptedDeviceId === 'string' && acceptedDeviceId) {
      evictSlashCommandCacheForDevice(acceptedDeviceId, {
        bumpGeneration: false,
        shouldRefetch: true,
      });
    }
  } else if (ev.type === 'devices' && ev.data && typeof ev.data === 'object') {
    const snap = ev.data as {
      runners?: RunnerDevice[];
      directoryConfirmed?: boolean;
      directoryComplete?: boolean;
    };
    if (Array.isArray(snap.runners) && (snap.directoryConfirmed !== false || snap.runners.length > 0)) {
      const prevVersions = new Map<string, string>();
      for (const prev of runtime.cachedRunners) {
        const ver = prev.appVersion?.trim();
        if (prev.deviceId && ver) prevVersions.set(prev.deviceId, ver);
      }
      for (const incoming of snap.runners) {
        const nextVer = incoming.appVersion?.trim();
        const prevVer = incoming.deviceId ? prevVersions.get(incoming.deviceId) : undefined;
        if (incoming.deviceId && prevVer && nextVer && prevVer !== nextVer) {
          evictSlashCommandCacheForDevice(incoming.deviceId, {
            bumpGeneration: true,
            shouldRefetch: Boolean(incoming.online && incoming.remoteControlEnabled),
          });
        }
      }
      const isCompleteDirectory =
        snap.directoryConfirmed !== false && snap.directoryComplete !== false;
      if (isCompleteDirectory) {
        runtime.cachedRunners = snap.runners.map((r) => ({ ...r }));
        runtime.cachedRunnersVersion += 1;
        runtime.cachedRunnersReplaceSeq += 1;
        if (eventLeaderTabId) {
          runtime.cachedRunnersReplaceSeqByLeader.set(
            eventLeaderTabId,
            runtime.cachedRunnersReplaceSeq,
          );
          runtime.pendingRunnerPatches.delete(eventLeaderTabId);
        } else {
          runtime.pendingRunnerPatches.clear();
        }
      } else if (snap.runners.length > 0) {
        const byId = new Map<string, RunnerDevice>(runtime.cachedRunners.map((r) => [r.deviceId, r]));
        const seq = ++runtime.cachedRunnersVersion;
        const leaderPatches =
          runtime.activeFullSyncCount > 0
            ? runtime.getPendingRunnerPatchesForLeader(eventLeaderTabId)
            : null;
        for (const runner of snap.runners) {
          byId.set(runner.deviceId, { ...runner });
          if (leaderPatches) {
            const prevPatch = leaderPatches.get(runner.deviceId) ?? {};
            leaderPatches.set(runner.deviceId, {
              ...prevPatch,
              snapshot: { seq, runner: { ...runner } },
            });
          }
        }
        runtime.cachedRunners = [...byId.values()];
      }
    }
  } else if (ev.type === 'device-config') {
    if (ev.data.snapshot) {
      runtime.mirroredDeviceConfigs.set(ev.data.deviceId, ev.data.snapshot);
      runtime.runnerMetaMemCache.set(ev.data.deviceId, ev.data.snapshot.meta);
    }
  } else if (ev.type === 'thread-live-state') {
    if (!runtime.liveThreads.applySnapshot(ev.data)) return;
    const reconciled = runtime.liveThreads.getSnapshot(ev.data.threadId);
    if (reconciled) {
      runtime.emitLocal({ type: 'thread-live-state', data: reconciled });
      return;
    }
  } else if (ev.type === 'thread-live-generation-cleared') {
    for (const threadId of ev.data.threadIds) runtime.liveThreads.dropGeneration(threadId);
  } else if (ev.type === 'pending-creations') {
    if (ev.data.senderTabId === runtime.tabLeader.tabId) {
      return;
    }
    if (ev.data.snapshot) {
      runtime.mirroredPendingCreations = { ...ev.data.snapshot };
      runtime.pendingCreationsVersion += 1;
      runtime.pendingCreationsSnapshotSeq = runtime.pendingCreationsVersion;
      if (eventLeaderTabId) {
        runtime.pendingCreationsSnapshotSeqByLeader.set(
          eventLeaderTabId,
          runtime.pendingCreationsVersion,
        );
        runtime.pendingCreationOps.delete(eventLeaderTabId);
      } else {
        runtime.pendingCreationOps.clear();
      }
    } else if (ev.data.patch) {
      const next = { ...runtime.mirroredPendingCreations };
      const seq = ++runtime.pendingCreationsVersion;
      const leaderOps =
        runtime.activeFullSyncCount > 0
          ? getPendingCreationOpsForLeader(runtime, eventLeaderTabId)
          : null;
      for (const [id, entry] of Object.entries(ev.data.patch)) {
        if (leaderOps) {
          leaderOps.set(id, { seq, entry });
        }
        if (entry === null) delete next[id];
        else next[id] = entry;
      }
      runtime.mirroredPendingCreations = next;
    }
  } else if (ev.type === 'runner-renamed') {
    const seq = ++runtime.cachedRunnersVersion;
    if (runtime.activeFullSyncCount > 0) {
      const leaderPatches = runtime.getPendingRunnerPatchesForLeader(eventLeaderTabId);
      const prevPatch = leaderPatches.get(ev.data.deviceId) ?? {};
      leaderPatches.set(ev.data.deviceId, {
        ...prevPatch,
        renamed: { seq, name: ev.data.name },
      });
    }
    runtime.cachedRunners = runtime.cachedRunners.map((r) =>
      r.deviceId === ev.data.deviceId ? { ...r, name: ev.data.name } : r,
    );
  } else if (ev.type === 'runner-removed') {
    runtime.recentDeletes.set(ev.data.deviceId, ++runtime.deleteEpoch);
    const seq = ++runtime.cachedRunnersVersion;
    if (runtime.activeFullSyncCount > 0) {
      const leaderPatches = runtime.getPendingRunnerPatchesForLeader(eventLeaderTabId);
      const prevPatch = leaderPatches.get(ev.data.deviceId) ?? {};
      leaderPatches.set(ev.data.deviceId, { ...prevPatch, removedSeq: seq });
    }
    runtime.cachedRunners = runtime.cachedRunners.filter((r) => r.deviceId !== ev.data.deviceId);
    runtime.mirroredDeviceConfigs.delete(ev.data.deviceId);
    runtime.runnerMetaMemCache.delete(ev.data.deviceId);
    runtime.deviceConfigs.forgetDevice(ev.data.deviceId);
    buddyAvatarCache.deleteForDevice(ev.data.deviceId);
    runtime.purgeRunnerThreadCaches(ev.data.deviceId);
    runtime.aggregator.removeRunner(ev.data.deviceId);
  } else if (ev.type === 'user-prefs') {
    const currentScope = runtime.activeScope ?? runtime.getCurrentScope();
    if (!ev.data.scope || !currentScope || ev.data.scope !== currentScope) {
      return;
    }
    if (ev.data.scopePrefs !== undefined) {
      runtime.cachedScopePrefs = ev.data.scopePrefs ? { ...ev.data.scopePrefs } : null;
    }
    if (ev.data.executorPrefs) {
      const incoming = cloneExecutorComposerPrefs(ev.data.executorPrefs.prefs);
      const existing = runtime.cachedExecutorPrefs.get(ev.data.executorPrefs.deviceId);
      if (ev.data.executorPrefs.supportsDirModel !== true && existing?.lastModelByDir) {
        const mergedByDir: Record<string, CachedComposerModelPref> = {
          ...(incoming.lastModelByDir ?? {}),
          ...cloneExecutorComposerPrefs(existing).lastModelByDir,
        };
        if (Object.keys(mergedByDir).length > 0) {
          incoming.lastModelByDir = mergedByDir;
        }
      }
      if (ev.data.executorPrefs.supportsDirPermission !== true && existing) {
        if (existing.lastPermissionMode !== undefined) {
          incoming.lastPermissionMode = existing.lastPermissionMode;
        }
        if (existing.lastPermissionModeByDir) {
          const mergedPermByDir: Record<string, string> = {
            ...(incoming.lastPermissionModeByDir ?? {}),
            ...cloneExecutorComposerPrefs(existing).lastPermissionModeByDir,
          };
          if (Object.keys(mergedPermByDir).length > 0) {
            incoming.lastPermissionModeByDir = mergedPermByDir;
          }
        }
      }
      runtime.cachedExecutorPrefs.set(ev.data.executorPrefs.deviceId, incoming);
    }
  } else if (ev.type === 'remote-push') {
    const rawPush =
      ev.data && typeof ev.data === 'object' ? (ev.data as Record<string, unknown>) : null;
    const rawChannel = typeof rawPush?.channel === 'string' ? rawPush.channel : '';
    if (rawChannel === PR_STATUS_CHANGED_CHANNEL || rawChannel === PR_REFS_CHANGED_CHANNEL) {
      const ownerId = extractDataOwnerIdFromScope(
        runtime.activeScope ?? runtime.getCurrentScope(),
      );
      const prPush = observePrPushRuntimeEvent(ev, ownerId);
      if (!prPush.accepted) return;
      runWhileSuppressingPrReadEvent(ev, () => runtime.emitLocal(ev));
      return;
    }
    const push = readRemotePush(ev.data);
    if (push) {
      const { snapshot: liveSnap, stale } = runtime.liveThreads.applyRemotePushResult(push);
      if (stale) return;
      if (push.kind === 'maker-event') {
        markHostTurnPushAccepted(push);
      }
      if (liveSnap) {
        runtime.emitLocal({ type: 'thread-live-state', data: liveSnap });
      }
      runtime.discardUnopenedTranscriptOnHistoryRemoval(push);
      if (push.kind === 'message-created') {
        const existing = runtime.threadMessagesMemCache.get(push.threadId);
        if (existing) {
          const msg = push.message;
          const prevList = unwrapMessages(existing.messages);
          const dup = prevList.some(
            (m) => (m.id && m.id === msg.id) || (m.clientId && m.clientId === msg.clientId),
          );
          const closed = replaceWithSettledRow(prevList, msg);
          if (closed) {
            runtime.setMemThreadMessages(push.threadId, { ...existing, messages: closed });
          } else if (!dup) {
            runtime.setMemThreadMessages(push.threadId, { ...existing, messages: [...prevList, msg] });
          }
        }
      } else if (push.kind === 'session-patched' && push.threadId && push.status === 'deleted') {
        runtime.aggregator.applyLocalThreadPatch(push.threadId, { status: 'deleted' });
        runtime.purgeDeletedThreadCache(push.threadId);
      } else if (push.kind === 'message-turn-cost' || push.kind === 'message-model-mismatch') {
        const existing = runtime.threadMessagesMemCache.get(push.threadId);
        if (existing) {
          const patched = applyTurnCostPatchToMessages(
            unwrapMessages(existing.messages),
            push.clientId,
            push.patch,
          );
          if (patched) {
            runtime.setMemThreadMessages(push.threadId, { ...existing, messages: patched });
          }
        }
      }
    }
  } else if (
    ev.type === 'threads-changed' &&
    (ev.data?.reason === 'delete' || ev.data?.reason === 'missing') &&
    typeof ev.data.threadId === 'string'
  ) {
    runtime.aggregator.applyLocalThreadPatch(ev.data.threadId, { status: 'deleted' });
    runtime.purgeDeletedThreadCache(ev.data.threadId);
  } else if (
    ev.type === 'threads-changed' &&
    ev.data?.reason === 'reconcile-active' &&
    typeof ev.data.threadId === 'string'
  ) {
    const cached = runtime.aggregator.getCachedThread(ev.data.threadId);
    if (cached?.status === 'archived') {
      runtime.aggregator.applyLocalThreadPatch(ev.data.threadId, { status: 'active' });
    }
  }
  if (
    ev.type === 'link-accept' ||
    ev.type === 'link-closed' ||
    ev.type === 'presence' ||
    ev.type === 'status' ||
    ev.type === 'runner-removed'
  ) {
    observeThreadUsageRuntimeEvent(ev);
    observePrReadRuntimeEvent(ev);
    runWhileSuppressingPrReadEvent(ev, () => runtime.emitLocal(ev));
    return;
  }
  if (ev.type === 'remote-push') {
    observeThreadUsageRuntimeEvent(ev);
  }
  runtime.emitLocal(ev);
}

export function applyPendingCreationPatchOnLeader(
  runtime: BrowserRuntimeContext,
  patch: Record<string, PendingThreadCreation | null>,
  senderTabId: string,
): void {
  const sanitizedPatch: Record<string, PendingThreadCreation | null> = {};
  const next = { ...runtime.mirroredPendingCreations };
  for (const [id, entry] of Object.entries(patch)) {
    if (entry === null) {
      delete next[id];
      sanitizedPatch[id] = null;
    } else {
      const clean = sanitizePendingCreationsForBroadcast({ [id]: entry })[id]!;
      next[id] = clean;
      sanitizedPatch[id] = clean;
    }
  }
  runtime.mirroredPendingCreations = next;
  runtime.pendingCreationsVersion += 1;
  const ev: NaraRuntimeEvent = {
    type: 'pending-creations',
    data: { senderTabId, patch: sanitizedPatch },
  };
  if (senderTabId !== runtime.tabLeader.tabId) {
    runtime.emitLocal(ev);
  }
  runtime.tabHub.broadcastEvent(ev);
}

export function publishPendingCreationsPatch(runtime: BrowserRuntimeContext, patch: Record<string, PendingThreadCreation | null>): void {
  if (Object.keys(patch).length === 0) return;
  if (runtime.isFollowerProxy()) {
    const sanitizedPatch: Record<string, PendingThreadCreation | null> = {};
    const next = { ...runtime.mirroredPendingCreations };
    const seq = ++runtime.pendingCreationsVersion;
    const localOps =
      runtime.activeFullSyncCount > 0 ? getPendingCreationOpsForLeader(runtime, '__local__') : null;
    for (const [id, entry] of Object.entries(patch)) {
      if (entry === null) {
        delete next[id];
        sanitizedPatch[id] = null;
        if (localOps) {
          localOps.set(id, { seq, entry: null });
        }
      } else {
        const clean = sanitizePendingCreationsForBroadcast({ [id]: entry })[id]!;
        next[id] = clean;
        sanitizedPatch[id] = clean;
        if (localOps) {
          localOps.set(id, { seq, entry: clean });
        }
      }
    }
    runtime.mirroredPendingCreations = next;
    const originScopeGen = runtime.scopeGeneration;
    const originScope = runtime.activeScope ?? runtime.getCurrentScope();
    void runtime.tabHub
      .callRpc('publishPendingCreationsPatch', [sanitizedPatch, runtime.tabLeader.tabId])
      .catch((err) => {
        const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
        if (
          code === 'ACCOUNT_SCOPE_CHANGED' &&
          runtime.scopeGeneration === originScopeGen &&
          (runtime.activeScope ?? runtime.getCurrentScope()) === originScope
        ) {
          runtime.triggerScopeMismatchSync();
        }
      });
    return;
  }
  runtime.applyPendingCreationPatchOnLeader(patch, runtime.tabLeader.tabId);
}
