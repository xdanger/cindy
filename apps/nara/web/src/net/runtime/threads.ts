import type { BrowserRuntimeContext } from './context';
import { prewarmPrRefsForDevice } from './projects';
import { RUNNER_INVOKE_BUDGET_MS, LIST_THREADS_RPC_TIMEOUT_MS } from './constants';
import {
  createRuntimeError,
  isAbsoluteDevicePath,
  localizeWorkingDirError,
  attachmentInvokeTimeoutMs,
  isTimeoutInvokeError,
  buildQueuedMessagePayload,
  computeThreadsSnapshotFingerprint,
} from './helpers';
import { readRuntimeLocale, translateRuntime } from '../../i18n/runtimeBridge';
import {
  confirmRemoteSessionDeletion,
  isInFlightDeviceLinkError,
  SESSION_DELETE_STATUS_CHANNEL,
  type Topic,
} from '@cindy/device-link';
import { patchSessionWithDeleteTarget, type SessionDeleteTarget } from '@cindy/maker-shared';
import {
  CREATE_SESSION_AND_ENQUEUE_CHANNEL,
  formatRemoteError,
  type CreateSessionAndEnqueueRequest,
  type CreateSessionAndEnqueueResult,
} from '@cindy/maker-shared/device-link-contract';
import { normalizeInputProjection } from '../../inputProjection';
import { devicePrReadLinkEpoch } from '../../threadPrStatusCache';
import { randomUuid } from '../browserCrypto';
import {
  extractErrorCode,
  isDeviceMissingChannelError as deviceLacksChannel,
} from '../channelErrors';
import {
  DEFAULT_MAX_MESSAGES_PER_THREAD,
  boundThreadMessagesResponse,
  resolveAuthCacheScope,
} from '../localCache';
import type { NaraRuntimeEvent } from '../runtimeContract';
import type { ThreadLiveSnapshot } from '../threadLiveState';
import type { BrowserThreadAggregator } from '../threads';
import { makeThreadKey, parseThreadKey } from '../../threadKey';
import { removeDeletedMessages, unwrapMessages } from '../../messageOrder';
import type {
  CreateThreadPayload,
  DeleteMessageResult,
  RawMessage,
  RunnerDevice,
  ThreadInputProjection,
  ThreadMetaPatch,
  SyncProvenance,
  ThreadsResponse,
} from '../../types';

export function collectRenameOverrides(runtime: BrowserRuntimeContext, sinceEpoch: number): Map<string, string> {
  const overrides = new Map<string, string>();
  if (runtime.renameEpoch !== sinceEpoch) {
    for (const [id, entry] of runtime.recentRenames.entries()) {
      if (entry.epoch > sinceEpoch) {
        overrides.set(id, entry.name);
      }
    }
  }
  return overrides;
}

function applyRecentRenamesToThreadsResponse(
  runtime: BrowserRuntimeContext,
  res: ThreadsResponse,
  sinceEpoch: number,
  executorId?: string | null,
): ThreadsResponse {
  const overrides = runtime.collectRenameOverrides(sinceEpoch);
  if (overrides.size === 0) return res;
  for (const [id, name] of overrides.entries()) {
    runtime.aggregator.renameRunner(id, name);
  }
  const runners = res.runners.map((r) => {
    const nextName = overrides.get(r.deviceId);
    return nextName ? { ...r, name: nextName } : r;
  });
  const threads = res.threads.map((th) => {
    const nextName = overrides.get(th.executorId);
    return nextName ? { ...th, executorName: nextName } : th;
  });
  const buddies = executorId
    ? (res.buddies ?? []).map((b) => {
        const nextName = overrides.get(b.executorId);
        if (!nextName) return b;
        const extraCount = (b.memberKeys?.length ?? 1) - 1;
        return { ...b, executorName: extraCount > 0 ? `${nextName} (+${extraCount})` : nextName };
      })
    : runtime.aggregator.getCachedBuddies();
  return { ...res, runners, threads, buddies };
}

function applyRecentDeletesToThreadsResponse(
  runtime: BrowserRuntimeContext,
  res: ThreadsResponse,
  sinceEpoch: number,
  executorId?: string | null,
): ThreadsResponse {
  if (runtime.deleteEpoch === sinceEpoch) return res;
  const deleted = new Set<string>();
  for (const [id, epoch] of runtime.recentDeletes) {
    if (epoch > sinceEpoch) deleted.add(id);
  }
  if (deleted.size === 0) return res;
  for (const id of deleted) runtime.aggregator.removeRunner(id);
  const threads = res.threads.filter((th) => !deleted.has(th.executorId));
  return {
    ...res,
    runners: res.runners.filter((r) => !deleted.has(r.deviceId)),
    threads,
    counts: {
      total: threads.length,
      running: threads.filter((t) => t.running).length,
      needsYou: threads.filter((t) => t.needsYou).length,
    },
    errors: res.errors.filter((e) => !deleted.has(e.executorId)),
    ...(res.unhealthyRunners
      ? { unhealthyRunners: res.unhealthyRunners.filter((e) => !deleted.has(e.executorId)) }
      : {}),
    ...(res.interruptedRunnerIds
      ? { interruptedRunnerIds: res.interruptedRunnerIds.filter((id) => !deleted.has(id)) }
      : {}),
    buddies: runtime.aggregator.getCachedBuddies(executorId),
  };
}

export async function listThreads(
  runtime: BrowserRuntimeContext,
  status: 'active' | 'archived' = 'active',
  limit = 80,
  executorId?: string | null,
  force = false,
  onlyRunnerIds?: readonly string[] | null,
): Promise<ThreadsResponse> {
  const normalizedOnlyRunners =
    onlyRunnerIds && onlyRunnerIds.length > 0 ? [...new Set(onlyRunnerIds)] : null;
  const attachProvenance = (err: unknown, provenance: SyncProvenance): void => {
    if (err && typeof err === 'object') {
      (err as { syncProvenance?: SyncProvenance }).syncProvenance = provenance;
    }
  };
  if (runtime.isFollowerProxy()) {
    const resolveFollowerScope = () => runtime.activeScope ?? runtime.getCurrentScope();
    const startScope = resolveFollowerScope();
    const startGen = runtime.scopeGeneration;
    const buildCancelledResponse = (byScopeReset: boolean): ThreadsResponse => ({
      threads: [],
      buddies: [],
      counts: { total: 0, running: 0, needsYou: 0 },
      runners: [],
      errors: [],
      unhealthyRunners: [],
      directoryConfirmed: false,
      directoryComplete: false,
      runnersUnresolved: true,
      cancelled: true,
      ...(byScopeReset ? { cancelledByScopeReset: true } : {}),
      syncProvenance: attemptProvenance,
    });
    let attemptProvenance: SyncProvenance = {
      tabRole: 'standby',
      leaderBuildVersion: runtime.tabLeader.getLeaderBuildVersion() ?? 'unknown',
    };
    const preRpcMirroredLeaderId = runtime.mirroredAppStateLeaderTabId;
    const preRpcMirroredScope = runtime.mirroredAppState?.auth?.authenticated
      ? resolveAuthCacheScope(runtime.mirroredAppState.auth)
      : null;
    let resolvedListLeaderId: string | null = runtime.tabLeader.getLeaderTabId();
    let leaderChangedDuringList = false;
    const unsubListLeaderWatch = runtime.tabLeader.onLeaderChange((nextId) => {
      if (nextId !== resolvedListLeaderId) {
        leaderChangedDuringList = true;
      }
    });
    try {
      const rawRes = await runtime.runOrProxy(
        'listThreads',
        [status, limit, executorId, force, normalizedOnlyRunners, startScope],
        async () => {
          const localRes = await runtime.listThreadsForCaller(
            status,
            limit,
            executorId,
            force,
            runtime.tabLeader.tabId,
            normalizedOnlyRunners,
          );
          return {
            ...localRes,
            accountScope:
              runtime.scopeGeneration === startGen && resolveFollowerScope() === startScope
                ? startScope
                : (resolveFollowerScope() ?? null),
          };
        },
        {
          retryOnFailover: true,
          shouldRetry: () =>
            runtime.scopeGeneration === startGen && resolveFollowerScope() === startScope,
          timeoutMs: LIST_THREADS_RPC_TIMEOUT_MS,
          onLeaderId: (leaderTabId) => {
            if (leaderTabId && resolvedListLeaderId && leaderTabId !== resolvedListLeaderId) {
              leaderChangedDuringList = true;
            }
            if (leaderTabId) {
              resolvedListLeaderId = leaderTabId;
            }
          },
          onAttempt: (prov) => {
            attemptProvenance = prov;
          },
        },
      );
      if (runtime.scopeGeneration !== startGen || resolveFollowerScope() !== startScope) {
        return buildCancelledResponse(true);
      }
      const hasAccountScopeAck = Boolean(
        rawRes && typeof rawRes === 'object' && 'accountScope' in rawRes,
      );
      if (rawRes.cancelledByScopeReset) {
        runtime.triggerScopeMismatchSync();
        return buildCancelledResponse(true);
      }
      if (!hasAccountScopeAck) {
        runtime.tabLeader.requestUpgradeHandoff();
        const runnersVerBeforeVerify = runtime.cachedRunnersVersion;
        const deleteEpochBeforeVerify = runtime.deleteEpoch;
        if (
          !(await runtime.verifyPreUpgradeLeaderScope(
            startGen,
            startScope,
            resolvedListLeaderId,
            preRpcMirroredLeaderId,
            preRpcMirroredScope,
            () => leaderChangedDuringList,
          )) ||
          runtime.cachedRunnersVersion !== runnersVerBeforeVerify ||
          runtime.deleteEpoch !== deleteEpochBeforeVerify
        ) {
          return buildCancelledResponse(false);
        }
      } else if (rawRes.accountScope !== startScope) {
        runtime.triggerScopeMismatchSync();
        return buildCancelledResponse(true);
      }
      const { accountScope: _ackScope, ...res } = rawRes;
      if (
        !executorId &&
        !normalizedOnlyRunners &&
        Array.isArray(res.runners) &&
        !res.runnersUnresolved
      ) {
        if (res.directoryConfirmed !== false && res.directoryComplete !== false) {
          runtime.cachedRunners = res.runners.map((r) => ({ ...r }));
          runtime.cachedRunnersVersion += 1;
          runtime.cachedRunnersReplaceSeq += 1;
          if (resolvedListLeaderId) {
            runtime.cachedRunnersReplaceSeqByLeader.set(
              resolvedListLeaderId,
              runtime.cachedRunnersReplaceSeq,
            );
            runtime.pendingRunnerPatches.delete(resolvedListLeaderId);
          } else {
            runtime.pendingRunnerPatches.clear();
          }
        } else if (res.runners.length > 0) {
          const byId = new Map<string, RunnerDevice>(runtime.cachedRunners.map((r) => [r.deviceId, r]));
          const seq = ++runtime.cachedRunnersVersion;
          const leaderPatches =
            runtime.activeFullSyncCount > 0
              ? runtime.getPendingRunnerPatchesForLeader(resolvedListLeaderId)
              : null;
          for (const runner of res.runners) {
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
      return { ...res, syncProvenance: attemptProvenance };
    } catch (err) {
      if (runtime.scopeGeneration !== startGen || resolveFollowerScope() !== startScope) {
        return buildCancelledResponse(true);
      }
      attachProvenance(err, attemptProvenance);
      throw err;
    } finally {
      unsubListLeaderWatch();
    }
  }
  const localProvenance: SyncProvenance = { tabRole: 'leader' };
  try {
    const res = await runtime.runTrackedLeaderOp(() =>
      runtime.listThreadsForCaller(
        status,
        limit,
        executorId,
        force,
        runtime.tabLeader.tabId,
        normalizedOnlyRunners,
      ),
    );
    return { ...res, syncProvenance: localProvenance };
  } catch (err) {
    attachProvenance(err, localProvenance);
    throw err;
  }
}

export async function listThreadsForCaller(
  runtime: BrowserRuntimeContext,
  status: 'active' | 'archived' = 'active',
  limit = 80,
  executorId: string | null | undefined,
  force = false,
  callerTabId: string,
  onlyRunnerIds?: readonly string[] | null,
): Promise<ThreadsResponse> {
  const startGen = runtime.scopeGeneration;
  const currentCooldownEpoch = runtime.aggregator.getRunnerCooldownOverrideEpoch();
  const currentSuspendEpoch = runtime.controller.checkSuspendWake();
  const onlyKey =
    onlyRunnerIds && onlyRunnerIds.length > 0 ? [...new Set(onlyRunnerIds)].sort().join(',') : '*';
  const inflightKey = `${startGen}:${status}:${limit}:${executorId ?? '*'}:${onlyKey}:${force ? '1' : '0'}`;
  const fullKey = `${startGen}:${status}:${limit}:${executorId ?? '*'}:*:${force ? '1' : '0'}`;
  const fullForcedKey = `${startGen}:${status}:${limit}:${executorId ?? '*'}:*:1`;
  const isReusable = (entry: { cooldownEpoch: number; suspendEpoch: number } | undefined): boolean =>
    Boolean(
      entry &&
        entry.cooldownEpoch === currentCooldownEpoch &&
        entry.suspendEpoch === currentSuspendEpoch,
    );
  const exactExisting = runtime.inFlightListThreads.get(inflightKey);
  const compatibleFull =
    onlyKey !== '*'
      ? (runtime.inFlightListThreads.get(fullKey) ??
        (!force ? runtime.inFlightListThreads.get(fullForcedKey) : undefined))
      : undefined;
  const existing =
    (isReusable(exactExisting) ? exactExisting : undefined) ??
    (isReusable(compatibleFull) ? compatibleFull : undefined);
  if (existing && !existing.joinedTabs.has(callerTabId)) {
    existing.joinedTabs.add(callerTabId);
    return existing.promise;
  }
  const startScope = runtime.activeScope ?? runtime.getCurrentScope();
  const startRenameEpoch = runtime.renameEpoch;
  const startDeleteEpoch = runtime.deleteEpoch;
  const startModelSeqByThread = new Map(runtime.sessionModelMutationSeq);
  let work: Promise<ThreadsResponse> | null = null;
  work = (async () => {
    const {
      response: rawRes,
      authoritativeRunnerIds,
      hasAuthoritativeUpdate,
    } = await runtime.aggregator.syncAllDetailed({
      status,
      limitPerRunner: limit,
      executorId,
      onlyRunnerIds,
      force,
    });
    if (runtime.scopeGeneration !== startGen) {
      return {
        threads: [],
        buddies: [],
        counts: { total: 0, running: 0, needsYou: 0 },
        runners: [],
        errors: [],
        unhealthyRunners: [],
        directoryConfirmed: false,
        directoryComplete: false,
        runnersUnresolved: true,
        cancelled: true,
        cancelledByScopeReset: true,
        authoritative: false,
      };
    }
    if (authoritativeRunnerIds.length > 0) {
      const authoritativeSet = new Set(authoritativeRunnerIds);
      for (let i = 0; i < rawRes.threads.length; i += 1) {
        const thread = rawRes.threads[i]!;
        if (!authoritativeSet.has(thread.executorId)) continue;
        const startSeq = startModelSeqByThread.get(thread.id) ?? 0;
        const merged = runtime.mergeNewerModelFieldsIntoThread(thread, startSeq);
        if (merged !== thread) {
          rawRes.threads[i] = merged;
          const cachedThread = runtime.aggregator.getCachedThread(thread.id);
          if (cachedThread) {
            cachedThread.agentKind = merged.agentKind;
            cachedThread.model = merged.model;
            cachedThread.providerId = merged.providerId;
            cachedThread.agentDeviceId = merged.agentDeviceId;
            cachedThread.effort = merged.effort;
            cachedThread.fastMode = merged.fastMode;
          }
        }
        if (runtime.sessionModelFieldVersions.has(thread.id)) {
          runtime.syncSessionModelFieldsFromRead(
            thread.id,
            merged as unknown as Record<string, unknown>,
            startSeq,
          );
        }
      }
    }
    const res =
      runtime.scopeGeneration === startGen
        ? applyRecentDeletesToThreadsResponse(
            runtime,
            applyRecentRenamesToThreadsResponse(runtime, rawRes, startRenameEpoch, executorId),
            startDeleteEpoch,
            executorId,
          )
        : rawRes;
    const unresolvedInterruptedRunners = res.runnersUnresolved === true;
    const effectiveRes =
      runtime.scopeGeneration === startGen &&
      unresolvedInterruptedRunners &&
      onlyKey === '*' &&
      runtime.cachedRunners.length > 0
        ? { ...res, runners: runtime.cachedRunners.map((r) => ({ ...r })) }
        : res;
    if (
      startScope &&
      runtime.scopeGeneration === startGen &&
      runtime.activeScope === startScope &&
      !executorId
    ) {
      if (onlyKey === '*' && !unresolvedInterruptedRunners) {
        if (
          effectiveRes.directoryConfirmed !== false &&
          effectiveRes.directoryComplete !== false
        ) {
          runtime.cachedRunners = effectiveRes.runners.map((r) => ({ ...r }));
          runtime.cachedRunnersVersion += 1;
          runtime.cachedRunnersReplaceSeq += 1;
          runtime.pendingRunnerPatches.clear();
        } else if (effectiveRes.runners.length > 0) {
          const byId = new Map<string, RunnerDevice>(
            runtime.cachedRunners.map((r) => [r.deviceId, r]),
          );
          for (const runner of effectiveRes.runners) {
            byId.set(runner.deviceId, { ...runner });
          }
          runtime.cachedRunners = [...byId.values()];
          runtime.cachedRunnersVersion += 1;
        }
      }
      if (hasAuthoritativeUpdate) {
        runtime.hydratedStatuses.add(status);
        const runnersWithThreads = new Set(effectiveRes.threads.map((thread) => thread.executorId));
        for (const deviceId of authoritativeRunnerIds) {
          if (runnersWithThreads.has(deviceId)) {
            void prewarmPrRefsForDevice(runtime, deviceId);
          }
        }
        const persistedRes =
          onlyKey !== '*' && runtime.cachedRunners.length > 0
            ? { ...effectiveRes, runners: runtime.cachedRunners.map((r) => ({ ...r })) }
            : effectiveRes;
        const snapFpKey = `${startScope}::${status}`;
        const snapFp = computeThreadsSnapshotFingerprint(persistedRes);
        if (runtime.lastPersistedSnapshotFp.get(snapFpKey) !== snapFp) {
          void runtime.localCache.putThreadsSnapshot(startScope, status, persistedRes).then((ok) => {
            if (ok && runtime.scopeGeneration === startGen && runtime.activeScope === startScope) {
              runtime.lastPersistedSnapshotFp.set(snapFpKey, snapFp);
            }
          });
        }
        for (const deviceId of authoritativeRunnerIds) {
          const exported = runtime.aggregator.exportRunnerMeta(deviceId);
          const liveAliases = runtime.deviceConfigs.peekLiveProjectAliases(deviceId);
          const patch = {
            ...(liveAliases ? { projectAliases: liveAliases } : {}),
            ...(exported.recentWorkdirs !== undefined
              ? { recentWorkdirs: exported.recentWorkdirs }
              : {}),
            ...(exported.buddies !== undefined ? { buddies: exported.buddies } : {}),
          };
          if (
            patch.projectAliases === undefined &&
            patch.recentWorkdirs === undefined &&
            patch.buddies === undefined
          ) {
            continue;
          }
          const metaFpKey = `${startScope}::${deviceId}::agg`;
          const aliasFpKey = `${startScope}::${deviceId}::projectAliases`;
          const aggNonAliasFp = JSON.stringify({
            recentWorkdirs: patch.recentWorkdirs ?? null,
            buddies: patch.buddies ?? null,
          });
          const nextAliasFp =
            patch.projectAliases !== undefined ? JSON.stringify(patch.projectAliases) : null;
          const aggNonAliasChanged =
            (patch.recentWorkdirs !== undefined || patch.buddies !== undefined) &&
            runtime.lastPersistedRunnerMetaFp.get(metaFpKey) !== aggNonAliasFp;
          const aliasChanged =
            nextAliasFp !== null && runtime.lastPersistedRunnerMetaFp.get(aliasFpKey) !== nextAliasFp;
          if (aggNonAliasChanged || aliasChanged) {
            void runtime.localCache.putRunnerMeta(startScope, deviceId, patch).then((ok) => {
              if (ok && runtime.scopeGeneration === startGen && runtime.activeScope === startScope) {
                if (patch.recentWorkdirs !== undefined || patch.buddies !== undefined) {
                  runtime.lastPersistedRunnerMetaFp.set(metaFpKey, aggNonAliasFp);
                }
                if (nextAliasFp !== null) {
                  runtime.lastPersistedRunnerMetaFp.set(aliasFpKey, nextAliasFp);
                }
              }
            });
          }
        }
      }
    }
    return { ...effectiveRes, authoritative: hasAuthoritativeUpdate };
  })().finally(() => {
    if (runtime.inFlightListThreads.get(inflightKey)?.promise === work) {
      runtime.inFlightListThreads.delete(inflightKey);
    }
  });
  runtime.inFlightListThreads.set(inflightKey, {
    promise: work,
    joinedTabs: new Set([callerTabId]),
    cooldownEpoch: currentCooldownEpoch,
    suspendEpoch: currentSuspendEpoch,
  });
  return work;
}

export async function createThread(runtime: BrowserRuntimeContext, payload: CreateThreadPayload): Promise<{ threadId: string | null; executorId: string; sessionId: string }> {
  const typedWorkingDir = payload.workingDir?.trim() ?? '';
  const createTimeoutMs =
    (typedWorkingDir && !isAbsoluteDevicePath(typedWorkingDir) ? RUNNER_INVOKE_BUDGET_MS : 0) +
    120_000 +
    Math.max(60_000, attachmentInvokeTimeoutMs(payload.attachments ?? [])) +
    15_000;
  const located =
    payload.uiLanguage !== undefined ? payload : { ...payload, uiLanguage: readRuntimeLocale() };
  return runtime.runOrProxy(
    'createThread',
    [located],
    async () => {
      const res = await createThreadLocal(runtime, located);
      runtime.emit({
        type: 'threads-changed',
        data: { reason: 'create-thread', threadId: res.threadId ?? undefined },
      });
      return res;
    },
    { timeoutMs: createTimeoutMs },
  );
}

async function resolveCreateWorkingDir(runtime: BrowserRuntimeContext, executorId: string, workingDir: string): Promise<string> {
  if (!workingDir || isAbsoluteDevicePath(workingDir)) return workingDir;
  try {
    const stat = await runtime.controller.invoke<Record<string, unknown>>(executorId, 'fs:stat-path', [
      { path: workingDir },
    ]);
    return (typeof stat?.resolvedPath === 'string' && stat.resolvedPath.trim()) || workingDir;
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    if (deviceLacksChannel(err)) return workingDir;
    if (message.includes('[FS_BROWSE_FAILED]')) {
      throw new Error(translateRuntime('runtime.errWorkdirUnavailable'));
    }
    throw err;
  }
}

type AtomicCreateAgentKind = CreateSessionAndEnqueueRequest['agentKind'];

const MAX_TRACKED_ATOMIC_UNSUPPORTED_EXECUTORS = 128;
const ATOMIC_CREATE_CHANNEL_UNSUPPORTED_RE =
  /^(?:\[IPC_ERROR\]\s*)?(?:\[(?:DEVICE_LINK_)?(?:CHANNEL_NOT_ALLOWED|UNKNOWN_CHANNEL)\]|(?:DEVICE_LINK_)?(?:CHANNEL_NOT_ALLOWED|UNKNOWN_CHANNEL)\b|(?:\[NOT_FOUND\]\s+)?no local IPC handler\b)/i;
const ATOMIC_CREATE_CAPABILITY_UNSUPPORTED_RE =
  /^(?:\[IPC_ERROR\]\s*)?(?:\[UNSUPPORTED_CAPABILITY\]|UNSUPPORTED_CAPABILITY\b)/;

const atomicCreateUnsupportedByRuntime = new WeakMap<BrowserRuntimeContext, Map<string, string>>();

function isAtomicCreateAgentKind(value: string): value is AtomicCreateAgentKind {
  return value === 'claude-code' || value === 'codex' || value === 'pi' || value === 'acp';
}

function resolveAtomicCreateFingerprint(
  runtime: BrowserRuntimeContext,
  executorId: string,
): string {
  const usageGen = runtime.usageProviderListGen.get(executorId) ?? 0;
  const deleteEpoch = runtime.recentDeletes.get(executorId) ?? 0;
  const cachedVersion =
    runtime.cachedRunners.find((runner) => runner.deviceId === executorId)?.appVersion ?? '';
  const directoryVersion =
    runtime.controller
      .getLatestDirectorySnapshot?.()
      ?.runners.find((runner) => runner.deviceId === executorId)?.appVersion ?? '';
  const linked =
    runtime.controller.getStatusSnapshot?.()?.linkedDeviceIds?.includes(executorId) === true
      ? '1'
      : '0';
  const linkEpoch = devicePrReadLinkEpoch(executorId);
  return `${runtime.scopeGeneration}:${runtime.leadershipTerm}:${usageGen}:${deleteEpoch}:${linkEpoch}:${linked}:${cachedVersion}|${directoryVersion}`;
}

function isAtomicCreateUnsupported(
  runtime: BrowserRuntimeContext,
  executorId: string,
  fingerprint: string,
): boolean {
  const byExecutor = atomicCreateUnsupportedByRuntime.get(runtime);
  const recorded = byExecutor?.get(executorId);
  if (recorded === undefined) return false;
  if (recorded === fingerprint) return true;
  byExecutor!.delete(executorId);
  return false;
}

function markAtomicCreateUnsupported(
  runtime: BrowserRuntimeContext,
  executorId: string,
  fingerprint: string,
): void {
  let byExecutor = atomicCreateUnsupportedByRuntime.get(runtime);
  if (!byExecutor) {
    byExecutor = new Map();
    atomicCreateUnsupportedByRuntime.set(runtime, byExecutor);
  }
  if (byExecutor.has(executorId)) {
    byExecutor.delete(executorId);
  } else if (byExecutor.size >= MAX_TRACKED_ATOMIC_UNSUPPORTED_EXECUTORS) {
    const oldest = byExecutor.keys().next().value;
    if (oldest !== undefined) byExecutor.delete(oldest);
  }
  byExecutor.set(executorId, fingerprint);
}

function clearAtomicCreateUnsupported(runtime: BrowserRuntimeContext, executorId: string): void {
  atomicCreateUnsupportedByRuntime.get(runtime)?.delete(executorId);
}

function isAtomicCreateChannelUnsupported(err: unknown): boolean {
  const formatted = formatRemoteError(err);
  if (/\bworkingDir not allowed\b/i.test(formatted)) return false;
  if (deviceLacksChannel(err)) return true;
  const code = extractErrorCode(err);
  if (
    code === 'CHANNEL_NOT_ALLOWED' ||
    code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' ||
    code === 'UNKNOWN_CHANNEL'
  ) {
    return true;
  }
  return ATOMIC_CREATE_CHANNEL_UNSUPPORTED_RE.test(formatted);
}

function isAtomicCreateCapabilityUnsupported(err: unknown): boolean {
  if (extractErrorCode(err) === 'UNSUPPORTED_CAPABILITY') return true;
  return ATOMIC_CREATE_CAPABILITY_UNSUPPORTED_RE.test(formatRemoteError(err));
}

function isAmbiguousAtomicInvokeError(err: unknown): boolean {
  if (isTimeoutInvokeError(err)) return true;
  if (isInFlightDeviceLinkError(err)) return true;
  return Boolean(
    err && typeof err === 'object' && (err as { inFlight?: unknown }).inFlight === true,
  );
}

function localizeAtomicCreateError(err: unknown, agentKind: AtomicCreateAgentKind): unknown {
  const localized = localizeWorkingDirError(err);
  if (!(localized instanceof Error)) return localized;
  if (/\[AUTH_REQUIRED\]/.test(localized.message)) {
    localized.message = translateRuntime(
      agentKind === 'codex'
        ? 'thread.error.codexAuthRequired'
        : 'thread.error.piGatewayAuthUnavailable',
    );
  }
  return localized;
}

function markUncertainAtomicError(err: unknown, agentKind: AtomicCreateAgentKind): Error {
  const localized = localizeAtomicCreateError(err, agentKind);
  const uncertain = localized instanceof Error ? localized : new Error(String(localized));
  (uncertain as Error & { uncertainDelivery?: boolean }).uncertainDelivery = true;
  return uncertain;
}

function hasBlockedAtomicProjection(projection: ThreadInputProjection): boolean {
  return Boolean(
    projection.error ||
      projection.queuePaused ||
      projection.unsentInputs?.length ||
      projection.autoResumePending ||
      projection.autoResumeRecovery ||
      projection.usageLimitWait ||
      projection.networkRecoveryWait ||
      projection.tailRecovery,
  );
}

function hasVisibleAtomicProjection(projection: ThreadInputProjection): boolean {
  return projection.pendingQueue.length > 0 || hasBlockedAtomicProjection(projection);
}

async function subscribeCreatedThread(
  runtime: BrowserRuntimeContext,
  executorId: string,
  sessionId: string,
  threadId: string,
  scopeGen: number,
): Promise<void> {
  if (runtime.scopeGeneration !== scopeGen) return;
  await runtime.controller
    .subscribe(executorId, ['sessions', `session:${sessionId}` as Topic])
    .then(() => {
      if (runtime.scopeGeneration !== scopeGen) return;
      runtime.confirmedThreadSubscriptions.add(threadId);
      if (!runtime.tabHub.isThreadSubscribed(threadId)) {
        runtime.creationOnlySubscriptions.add(threadId);
      }
    })
    .catch(() => undefined);
}

async function reconcileRemoteStopAfterAtomicAcceptance(
  runtime: BrowserRuntimeContext,
  executorId: string,
  sessionId: string,
  threadId: string,
  clientId: string,
  scopeGen: number,
): Promise<{ confirmed: boolean; error?: unknown }> {
  if (runtime.disposed || runtime.scopeGeneration !== scopeGen) {
    return { confirmed: false };
  }
  let removeErr: unknown;
  let removeRaw: unknown = null;
  try {
    removeRaw = await runtime.controller.invoke<unknown>(executorId, 'maker:input:remove', [
      sessionId,
      clientId,
      { durableDelivery: true },
    ]);
  } catch (err) {
    removeErr = err;
  }
  if (runtime.disposed || runtime.scopeGeneration !== scopeGen) {
    return { confirmed: false };
  }
  const removeCancelled = Boolean(
    removeRaw &&
      typeof removeRaw === 'object' &&
      (removeRaw as { inputDeliveryCancelled?: unknown }).inputDeliveryCancelled === true,
  );
  let stopErr: unknown;
  let stopRaw: unknown = null;
  let stopSucceeded = false;
  try {
    stopRaw = await runtime.controller.invoke<unknown>(executorId, 'maker:input:stop', [
      sessionId,
      { keepQueue: true, pauseQueue: true, stopRequestId: randomUuid() },
    ]);
    stopSucceeded = true;
  } catch (err) {
    stopErr = err;
  }
  if (runtime.disposed || runtime.scopeGeneration !== scopeGen) {
    return { confirmed: false };
  }
  const stopProjection = normalizeInputProjection(stopRaw);
  const removeProjection = normalizeInputProjection(removeRaw);
  const projection = stopProjection ?? removeProjection;
  if (projection) {
    const snap = runtime.liveThreads.applyInputProjection(threadId, projection);
    if (snap) runtime.emit({ type: 'thread-live-state', data: snap });
  }
  const stillQueuedInStop = Boolean(
    stopProjection?.pendingQueue.some((item) => item.clientId === clientId) ||
      stopProjection?.unsentInputs?.some((entry) => entry.item.clientId === clientId),
  );
  if (
    removeCancelled ||
    (!removeErr && stopSucceeded) ||
    (stopSucceeded && Boolean(stopProjection) && !stillQueuedInStop)
  ) {
    return { confirmed: true };
  }
  return { confirmed: false, error: stopErr ?? removeErr };
}

function reconcileAtomicProjectionAfterSubscribe(
  runtime: BrowserRuntimeContext,
  executorId: string,
  sessionId: string,
  threadId: string,
  scopeGen: number,
  initialProjection: ThreadInputProjection | null,
): void {
  if (runtime.disposed || runtime.scopeGeneration !== scopeGen) return;
  const baseProjectionVersion = runtime.liveThreads.getProjectionVersion(threadId);
  const baseTurnVersion = runtime.liveThreads.getTurnVersion(threadId);
  const baseHost =
    initialProjection?.queueSnapshot?.host ??
    runtime.liveThreads.getSnapshot(threadId)?.inputProjection?.queueSnapshot?.host ??
    null;
  let threadCleared = false;
  const stopClearWatch = runtime.liveThreads.onThreadCleared(threadId, () => {
    threadCleared = true;
  });
  void runtime.controller
    .invoke<unknown>(executorId, 'maker:input:get-projection', [sessionId])
    .then((raw) => {
      if (threadCleared || runtime.disposed || runtime.scopeGeneration !== scopeGen) return;
      const fresh = normalizeInputProjection(raw);
      if (!fresh) return;
      const initSnap = initialProjection?.queueSnapshot;
      if (
        initSnap &&
        fresh.queueSnapshot &&
        initSnap.host === fresh.queueSnapshot.host &&
        fresh.queueSnapshot.sequence < initSnap.sequence
      ) {
        return;
      }
      const currentProj = runtime.liveThreads.getSnapshot(threadId)?.inputProjection ?? null;
      const currentHost = currentProj?.queueSnapshot?.host ?? null;
      if (
        baseHost !== null &&
        currentHost !== null &&
        currentHost !== baseHost &&
        fresh.queueSnapshot?.host === baseHost
      ) {
        return;
      }
      if (
        !fresh.queueSnapshot &&
        runtime.liveThreads.getProjectionVersion(threadId) !== baseProjectionVersion
      ) {
        return;
      }
      const hadVisible = Boolean(currentProj && hasVisibleAtomicProjection(currentProj));
      if (!hasVisibleAtomicProjection(fresh) && !hadVisible) return;
      const turnChanged = runtime.liveThreads.getTurnVersion(threadId) !== baseTurnVersion;
      const preserveTurnState = turnChanged || !hasBlockedAtomicProjection(fresh);
      const snap = runtime.liveThreads.applyInputProjection(threadId, fresh, {
        bumpVersion: Boolean(fresh.queueSnapshot),
        preserveTurnState,
      });
      if (snap) runtime.emit({ type: 'thread-live-state', data: snap });
    })
    .catch(() => undefined)
    .finally(() => {
      stopClearWatch();
    });
}

async function createThreadLocal(runtime: BrowserRuntimeContext, payload: CreateThreadPayload): Promise<{ threadId: string | null; executorId: string; sessionId: string }> {
  const executorId = payload.executorId.trim();
  if (!executorId) throw new Error(translateRuntime('runtime.errSelectDevice'));
  const startScopeGen = runtime.scopeGeneration;
  const assertScopeCurrent = () => {
    if (runtime.scopeGeneration !== startScopeGen) {
      throw createRuntimeError('Session changed', {
        code: 'SESSION_CHANGED',
        uncertainDelivery: false,
      });
    }
  };
  const agentKind = payload.agentKind?.trim() || 'claude-code';
  const model = payload.model?.trim() || undefined;
  const providerId = payload.providerId?.trim() || undefined;
  const agentDeviceId = payload.agentDeviceId?.trim() || undefined;
  const effort = payload.effort?.trim() || undefined;
  const fastMode = payload.fastMode;
  const permissionMode = payload.permissionMode?.trim() || undefined;
  const firstPrompt = payload.prompt?.trim() ?? '';
  const attachments = payload.attachments ? [...payload.attachments] : [];

  const requestedSessionId = payload.sessionId?.trim() || undefined;
  const requestedThreadId = requestedSessionId ? makeThreadKey(executorId, requestedSessionId) : null;
  const initialStopGen = requestedThreadId
    ? (runtime.threadStopGeneration.get(requestedThreadId) ?? 0)
    : 0;
  const isStopped = (targetThreadId: string): boolean => {
    const requestedStopped =
      requestedThreadId !== null &&
      (runtime.threadStopGeneration.get(requestedThreadId) ?? 0) !== initialStopGen;
    const targetStopped =
      targetThreadId !== requestedThreadId &&
      (runtime.threadStopGeneration.get(targetThreadId) ?? 0) > 0;
    return requestedStopped || targetStopped;
  };
  const assertNotStopped = (
    targetThreadId: string,
    createdThread?: { threadId: string; executorId: string; sessionId: string },
  ) => {
    if (isStopped(targetThreadId)) {
      throw createRuntimeError('Message cancelled by Stop', {
        code: 'CANCELLED_BY_STOP',
        ...(createdThread ? { createdThread } : {}),
      });
    }
  };
  const workingDir = await resolveCreateWorkingDir(
    runtime,
    executorId,
    payload.workingDir?.trim() ?? '',
  ).finally(() => {
    if (requestedThreadId) assertNotStopped(requestedThreadId);
  });
  assertScopeCurrent();

  const hasFirstMessage = Boolean(firstPrompt || attachments.length > 0);
  if (hasFirstMessage && model && isAtomicCreateAgentKind(agentKind)) {
    const startFingerprint = resolveAtomicCreateFingerprint(runtime, executorId);
    if (!isAtomicCreateUnsupported(runtime, executorId, startFingerprint)) {
      const atomicSessionId = requestedSessionId || randomUuid();
      const atomicThread = {
        threadId: makeThreadKey(executorId, atomicSessionId),
        executorId,
        sessionId: atomicSessionId,
      };
      assertNotStopped(atomicThread.threadId);
      const queued = buildQueuedMessagePayload({
        text: firstPrompt,
        attachments,
        agentKind,
        workingDir,
        model,
        effort,
        permissionMode,
        fastMode,
        providerId,
        slashCommandRanges: payload.slashCommandRanges,
        clientId: payload.clientId,
        uiLanguage: payload.uiLanguage ?? readRuntimeLocale(),
      });
      const atomicRequest: CreateSessionAndEnqueueRequest = {
        id: atomicSessionId,
        agentKind,
        model,
        ...(providerId ? { providerId } : {}),
        ...(agentDeviceId ? { agentDeviceId } : {}),
        ...(effort ? { effort } : {}),
        ...(fastMode !== undefined ? { fastMode } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(workingDir ? { workingDir, workspaceKind: 'project' } : { workspaceKind: 'dialogue' }),
        deferRuntimeStart: true,
        firstMessage: { ...queued, durableDelivery: true },
        enqueueOpts: { sendAtMs: Date.now() },
      };
      let dispatchFingerprint = startFingerprint;
      const invokeOpts = {
        ...(attachments.length > 0 ? { timeoutMs: attachmentInvokeTimeoutMs(attachments) } : {}),
        beforeDispatch: () => {
          assertScopeCurrent();
          assertNotStopped(atomicThread.threadId);
          dispatchFingerprint = resolveAtomicCreateFingerprint(runtime, executorId);
        },
      };
      const cancelKey = `${atomicThread.threadId}::${queued.clientId}`;
      let remoteStopObserved = false;
      const onRuntimeEvent = (ev: NaraRuntimeEvent) => {
        if (
          ev.type === 'thread-live-state' &&
          ev.data.threadId === atomicThread.threadId &&
          isStopped(atomicThread.threadId) &&
          ev.data.inputProjection !== null &&
          (ev.data.inputProjection.queuePaused === true ||
            (ev.data.inputProjection.pendingQueue.length === 0 &&
              !ev.data.inputProjection.unsentInputs?.length &&
              ev.data.inputProjection.turnInProgress !== true))
        ) {
          remoteStopObserved = true;
        }
      };
      const handleStopAfterAtomicAcceptance = async (
        targetThread: { threadId: string; executorId: string; sessionId: string },
        alreadyCancelledByRemove: boolean,
      ): Promise<void> => {
        const cancelledByRemove =
          alreadyCancelledByRemove || runtime.cancelledEnqueueClientIds.delete(cancelKey);
        if (cancelledByRemove || remoteStopObserved) {
          throw createRuntimeError('Message cancelled by Stop', {
            code: 'CANCELLED_BY_STOP',
            createdThread: targetThread,
          });
        }
        if (!isStopped(targetThread.threadId)) return;
        assertScopeCurrent();
        const reconciled = await reconcileRemoteStopAfterAtomicAcceptance(
          runtime,
          executorId,
          targetThread.sessionId,
          targetThread.threadId,
          queued.clientId,
          startScopeGen,
        );
        assertScopeCurrent();
        if (reconciled.confirmed) {
          throw createRuntimeError('Message cancelled by Stop', {
            code: 'CANCELLED_BY_STOP',
            createdThread: targetThread,
          });
        }
        const stopFailure =
          reconciled.error instanceof Error
            ? reconciled.error
            : new Error(translateRuntime('runtime.errSendUnconfirmed'));
        throw Object.assign(stopFailure, {
          createdThread: targetThread,
          uncertainDelivery: true,
        });
      };
      runtime.listeners.add(onRuntimeEvent);
      let fallbackToLegacy = false;
      let atomicResult: CreateSessionAndEnqueueResult | null = null;
      try {
        const untrackPending = runtime.trackPendingEnqueue(atomicThread.threadId, queued.clientId);
        try {
          atomicResult = await runtime.controller.invoke<CreateSessionAndEnqueueResult>(
            executorId,
            CREATE_SESSION_AND_ENQUEUE_CHANNEL,
            [atomicRequest],
            invokeOpts,
          );
        } catch (err) {
          if (err && typeof err === 'object' && (err as { code?: unknown }).code === 'CANCELLED_BY_STOP') {
            runtime.cancelledEnqueueClientIds.delete(cancelKey);
            throw err;
          }
          if (err && typeof err === 'object' && (err as { code?: unknown }).code === 'SESSION_CHANGED') {
            runtime.cancelledEnqueueClientIds.delete(cancelKey);
            throw err;
          }
          const cancelledByRemove = runtime.cancelledEnqueueClientIds.delete(cancelKey);
          const stoppedDuringFlight = cancelledByRemove || isStopped(atomicThread.threadId);
          if (isAmbiguousAtomicInvokeError(err)) {
            assertScopeCurrent();
            const accepted = await runtime.wasMessageAccepted(
              executorId,
              atomicSessionId,
              queued.clientId,
            );
            if (accepted) {
              await handleStopAfterAtomicAcceptance(atomicThread, cancelledByRemove);
              await subscribeCreatedThread(
                runtime,
                executorId,
                atomicSessionId,
                atomicThread.threadId,
                startScopeGen,
              );
              await handleStopAfterAtomicAcceptance(atomicThread, cancelledByRemove);
              reconcileAtomicProjectionAfterSubscribe(
                runtime,
                executorId,
                atomicSessionId,
                atomicThread.threadId,
                startScopeGen,
                null,
              );
              return {
                threadId: atomicThread.threadId,
                executorId,
                sessionId: atomicSessionId,
              };
            }
            if (
              cancelledByRemove ||
              runtime.cancelledEnqueueClientIds.delete(cancelKey) ||
              remoteStopObserved
            ) {
              throw createRuntimeError('Message cancelled by Stop', { code: 'CANCELLED_BY_STOP' });
            }
            throw markUncertainAtomicError(err, agentKind);
          }
          if (stoppedDuringFlight) {
            throw createRuntimeError('Message cancelled by Stop', { code: 'CANCELLED_BY_STOP' });
          }
          if (isAtomicCreateChannelUnsupported(err)) {
            if (resolveAtomicCreateFingerprint(runtime, executorId) === dispatchFingerprint) {
              markAtomicCreateUnsupported(runtime, executorId, dispatchFingerprint);
            }
            assertScopeCurrent();
            fallbackToLegacy = true;
          } else if (isAtomicCreateCapabilityUnsupported(err)) {
            assertScopeCurrent();
            fallbackToLegacy = true;
          } else {
            throw localizeAtomicCreateError(err, agentKind);
          }
        } finally {
          untrackPending();
        }

        if (!fallbackToLegacy) {
          const res = atomicResult;
          if (res?.status === 'deleted') {
            runtime.cancelledEnqueueClientIds.delete(cancelKey);
            throw createRuntimeError(translateRuntime('threadMenu.toast.deleted'), {
              code: 'SESSION_DELETED',
              uncertainDelivery: false,
            });
          }
          if (res?.status === 'archived') {
            runtime.cancelledEnqueueClientIds.delete(cancelKey);
            throw createRuntimeError(translateRuntime('threadMenu.toast.archived'), {
              code: 'SESSION_ARCHIVED',
              uncertainDelivery: false,
            });
          }
          if (!res || typeof res !== 'object' || Array.isArray(res) || res.status !== 'accepted') {
            runtime.cancelledEnqueueClientIds.delete(cancelKey);
            throw createRuntimeError(translateRuntime('runtime.errSendUnconfirmed'), {
              code: 'INVALID_RESPONSE',
              uncertainDelivery: true,
            });
          }
          clearAtomicCreateUnsupported(runtime, executorId);
          const sessionId =
            (typeof res.sessionId === 'string' && res.sessionId.trim()) || atomicSessionId;
          const resolvedThread = {
            threadId: makeThreadKey(executorId, sessionId),
            executorId,
            sessionId,
          };
          await handleStopAfterAtomicAcceptance(resolvedThread, false);
          const turnVersionBeforeSubscribe = runtime.liveThreads.getTurnVersion(
            resolvedThread.threadId,
          );
          await subscribeCreatedThread(
            runtime,
            executorId,
            sessionId,
            resolvedThread.threadId,
            startScopeGen,
          );
          const enqueued = normalizeInputProjection(res.projection);
          if (
            runtime.scopeGeneration === startScopeGen &&
            enqueued &&
            hasVisibleAtomicProjection(enqueued)
          ) {
            const turnChanged =
              runtime.liveThreads.getTurnVersion(resolvedThread.threadId) !==
              turnVersionBeforeSubscribe;
            const preserveTurnState = turnChanged || !hasBlockedAtomicProjection(enqueued);
            const snap = runtime.liveThreads.applyInputProjection(
              resolvedThread.threadId,
              enqueued,
              { preserveTurnState },
            );
            if (snap) runtime.emit({ type: 'thread-live-state', data: snap });
          }
          await handleStopAfterAtomicAcceptance(resolvedThread, false);
          reconcileAtomicProjectionAfterSubscribe(
            runtime,
            executorId,
            sessionId,
            resolvedThread.threadId,
            startScopeGen,
            enqueued,
          );
          return {
            threadId: resolvedThread.threadId,
            executorId,
            sessionId,
          };
        }
      } finally {
        runtime.listeners.delete(onRuntimeEvent);
      }
      assertScopeCurrent();
      if (requestedThreadId) assertNotStopped(requestedThreadId);
    }
  }

  assertScopeCurrent();
  const createPayload: Record<string, unknown> = {
    ...(requestedSessionId ? { id: requestedSessionId } : {}),
    agentKind,
    ...(model ? { model } : {}),
    ...(providerId ? { providerId } : {}),
    ...(agentDeviceId ? { agentDeviceId } : {}),
    ...(effort ? { effort } : {}),
    ...(fastMode !== undefined ? { fastMode } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(workingDir ? { workingDir, workspaceKind: 'project' } : { workspaceKind: 'dialogue' }),
  };
  const created = (await runtime.controller
    .invoke<Record<string, unknown>>(executorId, 'maker:create-session', [createPayload])
    .catch((err: unknown) => {
      throw localizeWorkingDirError(err);
    })) as Record<string, unknown>;
  const sessionId =
    (typeof created?.sessionId === 'string' && created.sessionId) ||
    (typeof created?.id === 'string' && created.id) ||
    '';
  if (sessionId && hasFirstMessage) {
    assertScopeCurrent();
    const createdThread = {
      threadId: makeThreadKey(executorId, sessionId),
      executorId,
      sessionId,
    };
    assertNotStopped(createdThread.threadId, createdThread);
    await subscribeCreatedThread(
      runtime,
      executorId,
      sessionId,
      createdThread.threadId,
      startScopeGen,
    );
    assertScopeCurrent();
    assertNotStopped(createdThread.threadId, createdThread);
    const resolvedWorkingDir =
      workingDir || (typeof created?.workDir === 'string' ? created.workDir.trim() : '');
    const queued = buildQueuedMessagePayload({
      text: firstPrompt,
      attachments,
      agentKind,
      workingDir: resolvedWorkingDir,
      model,
      effort,
      permissionMode,
      fastMode,
      providerId,
      slashCommandRanges: payload.slashCommandRanges,
      clientId: payload.clientId,
      uiLanguage: payload.uiLanguage ?? readRuntimeLocale(),
    });
    const invokeOpts = {
      ...(attachments.length > 0 ? { timeoutMs: attachmentInvokeTimeoutMs(attachments) } : {}),
      beforeDispatch: () => assertNotStopped(createdThread.threadId, createdThread),
    };
    const cancelKey = `${createdThread.threadId}::${queued.clientId}`;
    const untrackPending = runtime.trackPendingEnqueue(createdThread.threadId, queued.clientId);
    const enqueueScopeGen = runtime.scopeGeneration;
    try {
      const enqueued = normalizeInputProjection(
        await runtime.controller.invoke(
          executorId,
          'maker:input:enqueue',
          [sessionId, queued, { sendAtMs: Date.now() }],
          invokeOpts,
        ),
      );
      if (
        runtime.scopeGeneration === enqueueScopeGen &&
        enqueued?.unsentInputs?.some((entry) => entry.item.clientId === queued.clientId)
      ) {
        const snap = runtime.liveThreads.applyInputProjection(createdThread.threadId, enqueued);
        if (snap) runtime.emit({ type: 'thread-live-state', data: snap });
      }
      if (runtime.cancelledEnqueueClientIds.delete(cancelKey)) {
        throw createRuntimeError('Message cancelled by Stop', {
          code: 'CANCELLED_BY_STOP',
          createdThread,
        });
      }
    } catch (err) {
      if (err && typeof err === 'object' && (err as { code?: unknown }).code === 'CANCELLED_BY_STOP') {
        runtime.cancelledEnqueueClientIds.delete(cancelKey);
        (err as Error & { createdThread?: typeof createdThread }).createdThread = createdThread;
        throw err;
      }
      if (runtime.cancelledEnqueueClientIds.delete(cancelKey)) {
        throw createRuntimeError('Message cancelled by Stop', {
          code: 'CANCELLED_BY_STOP',
          createdThread,
        });
      }
      const accepted =
        isTimeoutInvokeError(err) &&
        (await runtime.wasMessageAccepted(executorId, sessionId, queued.clientId));
      if (!accepted) {
        const wrapped = err instanceof Error ? err : new Error(String(err));
        (wrapped as Error & { createdThread?: typeof createdThread }).createdThread = createdThread;
        throw wrapped;
      }
    } finally {
      untrackPending();
    }
  }
  return {
    threadId: sessionId ? makeThreadKey(executorId, sessionId) : null,
    executorId,
    sessionId,
  };
}

export async function unsubscribeThread(runtime: BrowserRuntimeContext, threadId: string): Promise<void> {
  runtime.tabHub.removeLocalThreadSubscription(threadId);
  if (runtime.isFollowerProxy()) {
    void runtime.tabHub.callRpc('unsubscribeOrphanThread', [threadId]).catch(() => undefined);
    return;
  }
  runtime.creationOnlySubscriptions.delete(threadId);
  if (runtime.tabHub.isThreadSubscribed(threadId)) return;
  runtime.confirmedThreadSubscriptions.delete(threadId);
  runtime.validatedOlderAnchors.delete(threadId);
  runtime.pendingOfflineRevalidations.delete(threadId);
  runtime.dropLiveGeneration(threadId);
  const parsed = parseThreadKey(threadId);
  if (!parsed) return;
  await runtime.controller
    .unsubscribe(parsed.executorId, [`session:${parsed.sessionId}` as Topic])
    .catch(() => undefined);
}

export async function subscribeThread(runtime: BrowserRuntimeContext, threadId: string, previousThreadId?: string | null): Promise<void> {
  const parsed = runtime.requireThreadKey(threadId);
  if (previousThreadId && previousThreadId !== threadId) {
    void runtime.localCache.flushPendingWrites(runtime.activeScope ?? undefined);
  }
  runtime.creationOnlySubscriptions.delete(threadId);
  const { removed } = runtime.tabHub.setLocalThreadSubscription(threadId, previousThreadId);
  if (runtime.isFollowerProxy()) {
    const resolveFollowerScope = () => runtime.activeScope ?? runtime.getCurrentScope();
    const startScope = resolveFollowerScope();
    const startGen = runtime.scopeGeneration;
    const scopeChangedError = () =>
      createRuntimeError('Account scope changed during thread subscription', {
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: false,
      });
    let res: {
      liveSnapshot: ThreadLiveSnapshot | null;
      accountScope?: string | null;
    };
    const preRpcMirroredLeaderId = runtime.mirroredAppStateLeaderTabId;
    const preRpcMirroredScope = runtime.mirroredAppState?.auth?.authenticated
      ? resolveAuthCacheScope(runtime.mirroredAppState.auth)
      : null;
    let resolvedSubLeaderId: string | null = runtime.tabLeader.getLeaderTabId();
    let leaderChangedDuringSub = false;
    const unsubSubLeaderWatch = runtime.tabLeader.onLeaderChange((nextId) => {
      if (nextId !== resolvedSubLeaderId) {
        leaderChangedDuringSub = true;
      }
    });
    try {
      try {
        res = await runtime.runOrProxy(
          'subscribeThreadForPeer',
          [threadId, startScope],
          async () => {
            const startSubTerm = runtime.leadershipTerm;
            if (runtime.scopeGeneration !== startGen || resolveFollowerScope() !== startScope) {
              throw scopeChangedError();
            }
            if (runtime.tabLeader.getState() !== 'leader') {
              throw createRuntimeError('Tab leader changed while request was in flight', {
                code: 'LEADER_CHANGED',
                uncertainDelivery: false,
              });
            }
            try {
              await runtime.subscribeThreadRemoteDeduped(threadId);
            } catch (err) {
              if (runtime.scopeGeneration !== startGen || resolveFollowerScope() !== startScope) {
                throw scopeChangedError();
              }
              if (runtime.tabLeader.getState() !== 'leader' || runtime.leadershipTerm !== startSubTerm) {
                throw createRuntimeError('Tab leader changed while request was in flight', {
                  code: 'LEADER_CHANGED',
                  uncertainDelivery: false,
                });
              }
              throw err;
            }
            if (runtime.scopeGeneration !== startGen || resolveFollowerScope() !== startScope) {
              throw scopeChangedError();
            }
            if (runtime.tabLeader.getState() !== 'leader' || runtime.leadershipTerm !== startSubTerm) {
              throw createRuntimeError('Tab leader changed while request was in flight', {
                code: 'LEADER_CHANGED',
                uncertainDelivery: false,
              });
            }
            return {
              liveSnapshot: runtime.liveThreads.getSnapshot(threadId),
              accountScope: startScope,
            };
          },
          {
            retryOnFailover: true,
            shouldRetry: () =>
              runtime.scopeGeneration === startGen && resolveFollowerScope() === startScope,
            onLeaderId: (leaderTabId) => {
              if (leaderTabId && resolvedSubLeaderId && leaderTabId !== resolvedSubLeaderId) {
                leaderChangedDuringSub = true;
              }
              if (leaderTabId) {
                resolvedSubLeaderId = leaderTabId;
              }
            },
          },
        );
      } catch (err) {
        const errCode = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
        if (
          errCode === 'ACCOUNT_SCOPE_CHANGED' &&
          runtime.scopeGeneration === startGen &&
          resolveFollowerScope() === startScope
        ) {
          runtime.triggerScopeMismatchSync();
        }
        throw err;
      }
      if (runtime.scopeGeneration !== startGen || resolveFollowerScope() !== startScope || !res) {
        throw scopeChangedError();
      }
      let liveSeqBeforeVerify: number | null = null;
      if (!('accountScope' in res)) {
        runtime.tabLeader.requestUpgradeHandoff();
        liveSeqBeforeVerify = runtime.liveThreads.snapshotEventSeqs().get(threadId) ?? 0;
        if (
          !(await runtime.verifyPreUpgradeLeaderScope(
            startGen,
            startScope,
            resolvedSubLeaderId,
            preRpcMirroredLeaderId,
            preRpcMirroredScope,
            () => leaderChangedDuringSub,
          ))
        ) {
          throw scopeChangedError();
        }
      } else if (res.accountScope !== startScope) {
        runtime.triggerScopeMismatchSync();
        throw scopeChangedError();
      }
      if (
        res.liveSnapshot &&
        (liveSeqBeforeVerify === null ||
          (runtime.liveThreads.snapshotEventSeqs().get(threadId) ?? 0) === liveSeqBeforeVerify)
      ) {
        if (runtime.liveThreads.applySnapshot(res.liveSnapshot)) {
          runtime.emitLocal({
            type: 'thread-live-state',
            data: runtime.liveThreads.getSnapshot(res.liveSnapshot.threadId) ?? res.liveSnapshot,
          });
        }
      }
      return;
    } finally {
      unsubSubLeaderWatch();
    }
  }
  const startGen = runtime.scopeGeneration;
  const startTerm = runtime.leadershipTerm;
  const startScope = runtime.activeScope ?? runtime.getCurrentScope();
  const checkLocalSubTransition = () => {
    if (
      runtime.scopeGeneration !== startGen ||
      (runtime.activeScope ?? runtime.getCurrentScope()) !== startScope
    ) {
      throw createRuntimeError('Account scope changed during thread subscription', {
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: false,
      });
    }
    if (runtime.tabLeader.getState() !== 'leader' || runtime.leadershipTerm !== startTerm) {
      throw createRuntimeError('Tab leader changed while request was in flight', {
        code: 'LEADER_CHANGED',
        uncertainDelivery: false,
      });
    }
  };
  for (const removedId of removed) {
    runtime.confirmedThreadSubscriptions.delete(removedId);
    runtime.validatedOlderAnchors.delete(removedId);
    runtime.pendingOfflineRevalidations.delete(removedId);
    runtime.dropLiveGeneration(removedId);
    const prevParsed = parseThreadKey(removedId);
    if (prevParsed) {
      await runtime.controller
        .unsubscribe(prevParsed.executorId, [`session:${prevParsed.sessionId}` as Topic])
        .catch(() => undefined);
    }
    checkLocalSubTransition();
  }
  checkLocalSubTransition();
  try {
    await runtime.subscribeThreadRemoteDeduped(threadId);
  } catch (err) {
    checkLocalSubTransition();
    throw err;
  }
  checkLocalSubTransition();
}

export function purgeRunnerThreadCaches(runtime: BrowserRuntimeContext, deviceId: string, scopeOverride?: string | null): void {
  const prefix = `${deviceId}::`;
  const threadIds = new Set<string>();
  for (const status of ['active', 'archived'] as const) {
    for (const thread of runtime.aggregator.getCachedSnapshot(status, deviceId)) threadIds.add(thread.id);
  }
  for (const threadId of runtime.threadMessagesMemCache.keys()) {
    if (threadId.startsWith(prefix)) threadIds.add(threadId);
  }
  for (const threadId of threadIds) runtime.purgeDeletedThreadCache(threadId, scopeOverride);
}

export function purgeDeletedThreadCache(runtime: BrowserRuntimeContext, threadId: string, scopeOverride?: string | null): void {
  runtime.threadMessagesFetchSeq.set(threadId, (runtime.threadMessagesFetchSeq.get(threadId) ?? 0) + 1);
  runtime.threadHistoryGeneration.set(
    threadId,
    (runtime.threadHistoryGeneration.get(threadId) ?? 0) + 1,
  );
  runtime.threadMessagesLiveVersion.set(
    threadId,
    (runtime.threadMessagesLiveVersion.get(threadId) ?? 0) + 1,
  );
  runtime.threadMessagesMemCache.delete(threadId);
  runtime.lastPersistedThreadMessagesFp.delete(threadId);
  runtime.validatedOlderAnchors.delete(threadId);
  runtime.pendingOfflineRevalidations.delete(threadId);
  runtime.inFlightPushedMessages.delete(threadId);
  runtime.inFlightTurnCostPatches.delete(threadId);
  runtime.liveThreads.clearThread(threadId);
  const scope = scopeOverride ?? runtime.activeScope ?? runtime.getCurrentScope();
  if (scope) {
    void runtime.localCache.deleteThreadData(scope, threadId);
  }
}

export async function archiveThread(
  runtime: BrowserRuntimeContext,
  threadId: string,
  status: 'active' | 'archived' = 'archived',
  opts?: { discardWorktreeChanges?: true },
): Promise<void> {
  await runtime.facade.patchThreadMeta(threadId, {
    status,
    ...(opts?.discardWorktreeChanges ? { discardWorktreeChanges: true } : {}),
  });
}

export async function patchThreadMeta(runtime: BrowserRuntimeContext, threadId: string, patch: ThreadMetaPatch): Promise<Record<string, unknown> | null> {
  if (patch.status === 'deleted') {
    await runtime.facade.deleteThread(
      threadId,
      patch.deleteTarget ? { deleteTarget: patch.deleteTarget } : undefined,
    );
    const parsed = parseThreadKey(threadId);
    return parsed ? { id: parsed.sessionId, status: 'deleted' } : null;
  }
  return runtime.runOrProxy('patchThreadMeta', [threadId, patch], async () => {
    const parsed = runtime.requireThreadKey(threadId);
    const updated = (await runtime.controller.invoke<Record<string, unknown> | null>(
      parsed.executorId,
      'local-db:sessions:patch-meta',
      [parsed.sessionId, patch],
    )) ?? null;
    const localPatch: Parameters<BrowserThreadAggregator['applyLocalThreadPatch']>[1] = {};
    if (patch.status !== undefined) {
      localPatch.status =
        updated?.status === 'active' || updated?.status === 'archived'
          ? updated.status
          : patch.status;
    }
    if (patch.title !== undefined) {
      localPatch.title = typeof updated?.title === 'string' ? updated.title : patch.title;
    }
    if (patch.pinnedAt !== undefined) {
      localPatch.pinnedAt =
        updated && 'pinnedAt' in updated
          ? typeof updated.pinnedAt === 'string' && updated.pinnedAt.trim()
            ? updated.pinnedAt
            : null
          : patch.pinnedAt;
    }
    if (patch.snoozedUntil !== undefined) {
      localPatch.snoozedUntil =
        updated && 'snoozedUntil' in updated
          ? typeof updated.snoozedUntil === 'string' && updated.snoozedUntil.trim()
            ? updated.snoozedUntil
            : null
          : patch.snoozedUntil;
      if (updated && 'snoozedAt' in updated) {
        localPatch.snoozedAt =
          typeof updated.snoozedAt === 'string' && updated.snoozedAt.trim()
            ? updated.snoozedAt
            : null;
      }
    }
    runtime.aggregator.applyLocalThreadPatch(threadId, localPatch);
    runtime.emit({ type: 'threads-changed', data: { reason: 'patch-meta', threadId } });
    return updated;
  });
}

export async function deleteThread(
  runtime: BrowserRuntimeContext,
  threadId: string,
  opts?: { deleteTarget?: SessionDeleteTarget },
): Promise<void> {
  const wasFollower = runtime.isFollowerProxy();
  await runtime.runOrProxy('deleteThread', [threadId, opts], async () => {
    const parsed = runtime.requireThreadKey(threadId);
    const startGen = runtime.scopeGeneration;
    const startScope = runtime.activeScope ?? runtime.getCurrentScope();
    const assertCurrent = () => {
      if (
        runtime.scopeGeneration !== startGen ||
        (startScope && runtime.activeScope !== startScope)
      ) {
        throw createRuntimeError('Session changed', { code: 'SESSION_CHANGED' });
      }
    };

    await confirmRemoteSessionDeletion(parsed.sessionId, {
      assertCurrent,
      write: () =>
        patchSessionWithDeleteTarget({ status: 'deleted' as const }, opts?.deleteTarget, (body) =>
          runtime.controller.invoke<Record<string, unknown> | null>(
            parsed.executorId,
            'local-db:sessions:patch-meta',
            [parsed.sessionId, body],
          ),
        ),
      readStatus: () =>
        runtime.controller.invoke(parsed.executorId, SESSION_DELETE_STATUS_CHANNEL, [
          parsed.sessionId,
        ]),
    });

    assertCurrent();
    runtime.aggregator.applyLocalThreadPatch(threadId, { status: 'deleted' });
    runtime.purgeDeletedThreadCache(threadId, startScope);
    if (startScope && runtime.activeScope === startScope) {
      for (const status of ['active', 'archived'] as const) {
        const snap = runtime.buildCachedThreadsSnapshot(status);
        if (!snap) continue;
        const fpKey = `${startScope}::${status}`;
        const nextFp = computeThreadsSnapshotFingerprint(snap);
        if (runtime.lastPersistedSnapshotFp.get(fpKey) !== nextFp) {
          void runtime.localCache.putThreadsSnapshot(startScope, status, snap).then((ok) => {
            if (ok && runtime.scopeGeneration === startGen && runtime.activeScope === startScope) {
              runtime.lastPersistedSnapshotFp.set(fpKey, nextFp);
            }
          });
        }
      }
    }
    runtime.emit({ type: 'threads-changed', data: { reason: 'delete', threadId } });
  });
  if (wasFollower) {
    runtime.aggregator.applyLocalThreadPatch(threadId, { status: 'deleted' });
    runtime.purgeDeletedThreadCache(threadId);
  }
}

export async function deleteMessage(runtime: BrowserRuntimeContext, threadId: string, messageClientId: string): Promise<DeleteMessageResult> {
  return runtime.runOrProxy('deleteMessage', [threadId, messageClientId], async () => {
    const parsed = runtime.requireThreadKey(threadId);
    const { executorId, sessionId } = parsed;
    const res = (await runtime.controller.invoke<{
      sessionId?: string;
      clientId?: string;
      clientIds?: string[];
    } | null>(executorId, 'maker:message:delete', [sessionId, messageClientId])) ?? null;
    const deletedClientIds =
      Array.isArray(res?.clientIds) && res.clientIds.length > 0
        ? res.clientIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [messageClientId];
    const deletedSet = new Set(deletedClientIds);
    const scope = runtime.activeScope ?? runtime.getCurrentScope();
    const existing = runtime.threadMessagesMemCache.get(threadId);
    if (existing && deletedSet.size > 0) {
      const prevList = unwrapMessages(existing.messages);
      const nextList = removeDeletedMessages(prevList, deletedSet);
      if (nextList !== prevList) {
        const updated = boundThreadMessagesResponse(
          { ...existing, messages: nextList },
          DEFAULT_MAX_MESSAGES_PER_THREAD,
        );
        runtime.setMemThreadMessages(threadId, updated);
        if (scope) {
          runtime.persistThreadMessagesIfChanged(scope, runtime.scopeGeneration, threadId, updated);
        }
      }
    }
    return {
      sessionId: typeof res?.sessionId === 'string' && res.sessionId ? res.sessionId : sessionId,
      clientId: typeof res?.clientId === 'string' && res.clientId ? res.clientId : messageClientId,
      deletedClientIds,
    };
  });
}
