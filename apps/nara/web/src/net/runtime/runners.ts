import type { BrowserRuntimeContext } from './context';
import type { RejoinDeviceResult } from '../runtimeContract';
import {
  observePrReadRuntimeEvent,
  runWhileSuppressingPrReadEvent,
} from '../../threadPrStatusCache';
import { clearDevicePrRefsPrewarm } from './projects';
import {
  USAGE_PROVIDER_LIST_TTL_MS,
  LIST_RUNNERS_RPC_TIMEOUT_MS,
  RENAME_RUNNER_RPC_TIMEOUT_MS,
  DELETE_RUNNER_RPC_TIMEOUT_MS,
  REJOIN_DEVICE_RPC_TIMEOUT_MS,
} from './constants';
import { createRuntimeError, computeThreadsSnapshotFingerprint } from './helpers';
import { translateRuntime } from '../../i18n/runtimeBridge';
import { shouldOptimisticallyDropInteraction } from '../../interactionQuestionModel';
import type { AuthRegion } from '@cindy/auth-client';
import { recordRunnerMetaModelNames } from '../../modelNameCache';
import { getDeviceListSnapshotMeta } from '../browserController';
import { readRemotePush } from '../remoteEvents';
import { extractVisibleWorkdirs, type DeviceConfigSnapshot } from '../deviceConfigStore';
import {
  readDeviceProviderUsage,
  readDeviceUsageOverview,
  type ProviderUsageDeviceRead,
} from '../providerUsageRead';
import type { UsageOverview } from '../../providerUsage';
import { normalizeAgentKindToHarness } from '../../modelPickerPure';
import {
  mergeSlashCommands,
  normalizeAgentBuiltinCommands,
  normalizeAgentSkillCommands,
  normalizePiRuntimeStatus,
  type ListSlashCommandsParams,
  type ListSlashCommandsResult,
} from '../../slashCommands';
import type {
  RunnerDevice,
  RunnerMetaResponse,
  RunnerProjectAliasesSnapshot,
} from '../../types';

export function peekCachedRunnerMeta(runtime: BrowserRuntimeContext, deviceId: string): RunnerMetaResponse | null {
  return (
    runtime.mirroredDeviceConfigs.get(deviceId)?.meta ??
    runtime.deviceConfigs.peekMeta(deviceId) ??
    runtime.runnerMetaMemCache.get(deviceId) ??
    null
  );
}

export function getDeviceConfigSnapshot(runtime: BrowserRuntimeContext, deviceId: string): DeviceConfigSnapshot | null {
  if (runtime.isFollowerProxy()) {
    return runtime.mirroredDeviceConfigs.get(deviceId) ?? runtime.deviceConfigs.getSnapshot(deviceId);
  }
  return runtime.deviceConfigs.getSnapshot(deviceId);
}

export function retainDeviceConfig(runtime: BrowserRuntimeContext, deviceId: string): () => void {
  const retainer = runtime.tabHub.retainLocalConfigDevice(deviceId);
  if (!runtime.isFollowerProxy() && deviceId && retainer.added && !runtime.leaderConfigRetainers.has(deviceId)) {
    void runtime.controller.subscribe?.(deviceId, ['sessions'])?.catch(() => undefined);
    runtime.leaderConfigRetainers.set(deviceId, runtime.deviceConfigs.retainDevice(deviceId));
  }
  return () => {
    const { removed } = retainer.release();
    if (removed && !runtime.isFollowerProxy()) {
      const release = runtime.leaderConfigRetainers.get(deviceId);
      if (release) {
        runtime.leaderConfigRetainers.delete(deviceId);
        release();
      }
    }
  };
}

export function peekCachedRunnerWorkdirs(runtime: BrowserRuntimeContext, deviceId: string): string[] | null {
  const mirroredDirs = runtime.mirroredDeviceConfigs.get(deviceId)?.meta.workdirs;
  if (Array.isArray(mirroredDirs)) {
    return extractVisibleWorkdirs(mirroredDirs);
  }
  const storeDirs = runtime.deviceConfigs.peekWorkdirs(deviceId);
  if (storeDirs) return storeDirs;
  const cachedMeta = runtime.runnerMetaMemCache.get(deviceId);
  if (cachedMeta && Array.isArray(cachedMeta.workdirs)) {
    return extractVisibleWorkdirs(cachedMeta.workdirs);
  }
  const exported = runtime.aggregator.exportRunnerMeta(deviceId);
  if (Array.isArray(exported.recentWorkdirs)) {
    return extractVisibleWorkdirs(exported.recentWorkdirs);
  }
  return null;
}

export function peekCachedRunnerProjectAliases(runtime: BrowserRuntimeContext, deviceId: string): RunnerProjectAliasesSnapshot | null {
  if (runtime.isFollowerProxy()) {
    const mirroredAliases = runtime.mirroredDeviceConfigs.get(deviceId)?.meta.projectAliases;
    if (mirroredAliases) return mirroredAliases;
  }
  const storeAliases = runtime.deviceConfigs.peekProjectAliases(deviceId);
  if (storeAliases) return storeAliases;
  const cachedMeta = runtime.runnerMetaMemCache.get(deviceId);
  if (cachedMeta?.projectAliases) return cachedMeta.projectAliases;
  return runtime.aggregator.peekRunnerProjectAliases(deviceId);
}

export async function getCachedRunnerMeta(runtime: BrowserRuntimeContext, deviceId: string): Promise<RunnerMetaResponse | null> {
  const scope = runtime.activeScope ?? runtime.getCurrentScope();
  if (!scope) return runtime.facade.peekCachedRunnerMeta(deviceId);
  const startGen = runtime.scopeGeneration;

  const entry = await runtime.localCache.getRunnerMeta(scope, deviceId);
  if (runtime.scopeGeneration !== startGen || runtime.activeScope !== scope) return null;
  const persistedAliases = entry?.projectAliases ?? entry?.meta?.projectAliases;
  if (persistedAliases) {
    runtime.deviceConfigs.seedProjectAliases(deviceId, persistedAliases, { live: false });
  }
  if (entry?.projectOrder) runtime.deviceConfigs.seedProjectOrder(deviceId, entry.projectOrder);
  if (entry?.meta && !entry.meta.agentsLoadError) {
    const { projectAliases: _legacyMetaAliases, ...baseMeta } = entry.meta;
    const hydratedMeta: RunnerMetaResponse = {
      ...baseMeta,
      ...(persistedAliases ? { projectAliases: persistedAliases } : {}),
      ...(entry.projectOrder ? { projectOrder: entry.projectOrder } : {}),
    };
    runtime.deviceConfigs.hydrateFromCache(deviceId, hydratedMeta);
    const merged = runtime.deviceConfigs.peekMeta(deviceId) ?? hydratedMeta;
    runtime.runnerMetaMemCache.set(deviceId, merged);
    if (runtime.activeScopeModelNameGens?.scope === scope) {
      recordRunnerMetaModelNames(scope, merged, {
        deviceId,
        expectedGenerations: runtime.activeScopeModelNameGens.gens,
        fromCacheHydration: true,
      });
    }
    return merged;
  }
  return runtime.facade.peekCachedRunnerMeta(deviceId);
}

export async function listRunners(runtime: BrowserRuntimeContext): Promise<{
  runners: RunnerDevice[];
  directoryConfirmed?: boolean;
  directoryComplete?: boolean;
  interruptedBySuspend?: boolean;
}> {
  return runtime.runOrProxy(
    'listRunners',
    [],
    async () => {
      const startGen = runtime.scopeGeneration;
      const startRenameEpoch = runtime.renameEpoch;
      const rawRunners = await runtime.controller.listDevices();
      const listMeta = getDeviceListSnapshotMeta(rawRunners);
      const directoryConfirmed = listMeta?.directoryConfirmed ?? true;
      const directoryComplete = listMeta?.allDirectoriesConfirmed ?? directoryConfirmed;
      const interruptedBySuspend = listMeta?.interruptedBySuspend === true;
      if (runtime.scopeGeneration !== startGen) {
        throw createRuntimeError('Session changed', { code: 'SESSION_CHANGED' });
      }
      const effectiveRunners =
        interruptedBySuspend && rawRunners.length === 0
          ? runtime.cachedRunners.map((r) => ({ ...r }))
          : rawRunners;
      const overrides = runtime.collectRenameOverrides(startRenameEpoch);
      const runners =
        overrides.size === 0
          ? effectiveRunners
          : effectiveRunners.map((r) => {
              const nextName = overrides.get(r.deviceId);
              return nextName ? { ...r, name: nextName } : r;
            });
      return {
        runners,
        directoryConfirmed: interruptedBySuspend ? false : directoryConfirmed,
        directoryComplete: interruptedBySuspend ? false : directoryComplete,
        ...(interruptedBySuspend ? { interruptedBySuspend: true } : {}),
      };
    },
    { retryOnFailover: true, timeoutMs: LIST_RUNNERS_RPC_TIMEOUT_MS },
  );
}

export async function rejoinDevice(
  runtime: BrowserRuntimeContext,
  expectedScope?: {
        region: AuthRegion;
        userId: string;
      },
  opts?: { signal?: AbortSignal },
): Promise<RejoinDeviceResult> {
  const authState = runtime.getStateSnapshot().auth;
  const initiatingScope =
    expectedScope ??
    (authState.authenticated && authState.user?.id
      ? { region: authState.region, userId: authState.user.id }
      : undefined);
  if (!initiatingScope) {
    throw createRuntimeError(translateRuntime('runtime.errNotSignedIn'), {
      code: 'UNAUTHORIZED',
      status: 401,
    });
  }
  if (runtime.getTabLeadership() !== 'leader') {
    if (runtime.tabHub.hasChannel()) {
      return runtime.runOrProxy(
        'rejoinDevice',
        [initiatingScope],
        () => runtime.rejoinDevice(initiatingScope, opts),
        { timeoutMs: REJOIN_DEVICE_RPC_TIMEOUT_MS },
      );
    }
    throw createRuntimeError('Switch to the active tab to rejoin this device', {
      code: 'STANDBY_TAB',
    });
  }
  const liveAuth = runtime.auth.getState();
  if (
    !liveAuth.authenticated ||
    liveAuth.region !== initiatingScope.region ||
    liveAuth.user?.id !== initiatingScope.userId
  ) {
    throw createRuntimeError('Session changed', { code: 'SESSION_CHANGED' });
  }
  return runtime.runTrackedLeaderOp(() =>
    runtime.controller.rejoinDevice(initiatingScope, opts),
  );
}

export async function renameRunner(runtime: BrowserRuntimeContext, deviceId: string, name: string): Promise<{ deviceId: string; name: string }> {
  if (runtime.getTabLeadership() !== 'leader') {
    if (runtime.tabHub.hasChannel()) {
      return runtime.runOrProxy(
        'renameRunner',
        [deviceId, name],
        () => runtime.facade.renameRunner(deviceId, name),
        { timeoutMs: RENAME_RUNNER_RPC_TIMEOUT_MS },
      );
    }
    throw createRuntimeError('Switch to the active tab to rename devices', { code: 'STANDBY_TAB' });
  }
  const id = deviceId.trim();
  if (id && runtime.inFlightRenames.has(id)) {
    throw createRuntimeError('Rename already in progress for this device', {
      code: 'RENAME_IN_PROGRESS',
    });
  }
  const startGen = runtime.scopeGeneration;
  const startScope = runtime.activeScope ?? runtime.getCurrentScope();
  const assertScopeCurrent = () => {
    if (runtime.scopeGeneration !== startGen || (startScope && runtime.activeScope !== startScope)) {
      throw createRuntimeError('Session changed', { code: 'SESSION_CHANGED' });
    }
  };
  const applyLocalRename = (targetId: string, nextName: string) => {
    if (runtime.scopeGeneration !== startGen || (startScope && runtime.activeScope !== startScope)) return;
    runtime.recentRenames.set(targetId, { name: nextName, epoch: ++runtime.renameEpoch });
    runtime.cachedRunners = runtime.cachedRunners.map((r) =>
      r.deviceId === targetId ? { ...r, name: nextName } : r,
    );
    runtime.aggregator.renameRunner(targetId, nextName);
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
      const exported = runtime.aggregator.exportRunnerMeta(targetId);
      if (exported.buddies !== undefined) {
        const metaFpKey = `${startScope}::${targetId}::agg`;
        const metaFp = JSON.stringify({
          projectAliases: exported.projectAliases ?? null,
          recentWorkdirs: exported.recentWorkdirs ?? null,
          buddies: exported.buddies ?? null,
        });
        if (runtime.lastPersistedRunnerMetaFp.get(metaFpKey) !== metaFp) {
          void runtime.localCache.putRunnerMeta(startScope, targetId, exported).then((ok) => {
            if (ok && runtime.scopeGeneration === startGen && runtime.activeScope === startScope) {
              runtime.lastPersistedRunnerMetaFp.set(metaFpKey, metaFp);
            }
          });
        }
      }
    }
  };

  if (id) runtime.inFlightRenames.add(id);
  try {
    const renamed = await runtime.runTrackedLeaderOp(() =>
      runtime.controller.renameDevice(deviceId, name, assertScopeCurrent),
    );
    assertScopeCurrent();
    applyLocalRename(renamed.deviceId, renamed.name);
    runtime.emit({ type: 'runner-renamed', data: { deviceId: renamed.deviceId, name: renamed.name } });
    return renamed;
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      (error as { code?: unknown }).code === 'RENAME_PARTIAL' &&
      typeof (error as { appliedName?: unknown }).appliedName === 'string' &&
      id
    ) {
      const appliedName = (error as { appliedName: string }).appliedName;
      applyLocalRename(id, appliedName);
      runtime.emit({ type: 'runner-renamed', data: { deviceId: id, name: appliedName } });
    }
    throw error;
  } finally {
    if (id) runtime.inFlightRenames.delete(id);
  }
}

export async function deleteRunner(
  runtime: BrowserRuntimeContext,
  deviceId: string,
  expectedScope?: { region: AuthRegion; userId: string },
): Promise<{ deviceId: string; deleted: boolean }> {
  const authState = runtime.getStateSnapshot().auth;
  const initiatingScope =
    expectedScope ??
    (authState.authenticated && authState.user?.id
      ? { region: authState.region, userId: authState.user.id }
      : undefined);
  if (!initiatingScope) {
    throw createRuntimeError(translateRuntime('runtime.errNotSignedIn'), {
      code: 'UNAUTHORIZED',
      status: 401,
    });
  }
  if (runtime.getTabLeadership() !== 'leader') {
    if (runtime.tabHub.hasChannel()) {
      return runtime.runOrProxy(
        'deleteRunner',
        [deviceId, initiatingScope],
        () => runtime.deleteRunner(deviceId, initiatingScope),
        { timeoutMs: DELETE_RUNNER_RPC_TIMEOUT_MS },
      );
    }
    throw createRuntimeError('Switch to the active tab to delete devices', { code: 'STANDBY_TAB' });
  }
  const startGen = runtime.scopeGeneration;
  const startScope = runtime.activeScope ?? runtime.getCurrentScope();
  const assertScopeCurrent = () => {
    const liveAuth = runtime.auth.getState();
    if (
      runtime.scopeGeneration !== startGen ||
      (startScope && runtime.activeScope !== startScope) ||
      !liveAuth.authenticated ||
      liveAuth.region !== initiatingScope.region ||
      liveAuth.user?.id !== initiatingScope.userId
    ) {
      throw createRuntimeError('Session changed', { code: 'SESSION_CHANGED' });
    }
  };
  assertScopeCurrent();
  const result = await runtime.runTrackedLeaderOp(() =>
    runtime.controller.deleteDevice(deviceId, assertScopeCurrent),
  );
  assertScopeCurrent();
  if (!result.deleted) return result;
  const id = result.deviceId;
  runtime.recentDeletes.set(id, ++runtime.deleteEpoch);
  runtime.cachedRunners = runtime.cachedRunners.filter((r) => r.deviceId !== id);
  runtime.recentRenames.delete(id);
  runtime.runnerMetaMemCache.delete(id);
  runtime.mirroredDeviceConfigs.delete(id);
  runtime.deviceConfigs.forgetDevice(id);
  runtime.schedulesCacheByDevice.delete(id);
  runtime.purgeRunnerThreadCaches(id, startScope);
  runtime.aggregator.removeRunner(id);
  if (startScope) {
    for (const suffix of ['projectAliases', 'projectOrder', 'agg', 'modal']) {
      runtime.lastPersistedRunnerMetaFp.delete(`${startScope}::${id}::${suffix}`);
    }
    void runtime.localCache.deleteRunnerMeta(startScope, id);
    for (const status of ['active', 'archived'] as const) {
      const snap = runtime.buildCachedThreadsSnapshot(status);
      if (!snap) continue;
      const fpKey = `${startScope}::${status}`;
      const nextFp = computeThreadsSnapshotFingerprint(snap);
      if (runtime.lastPersistedSnapshotFp.get(fpKey) === nextFp) continue;
      void runtime.localCache.putThreadsSnapshot(startScope, status, snap).then((ok) => {
        if (ok && runtime.scopeGeneration === startGen && runtime.activeScope === startScope) {
          runtime.lastPersistedSnapshotFp.set(fpKey, nextFp);
        }
      });
    }
  }
  const removedEvent = { type: 'runner-removed' as const, data: { deviceId: id } };
  clearDevicePrRefsPrewarm(runtime, id);
  observePrReadRuntimeEvent(removedEvent);
  runWhileSuppressingPrReadEvent(removedEvent, () => runtime.emit(removedEvent));
  return result;
}

export function persistRunnerMetaCache(
  runtime: BrowserRuntimeContext,
  startGen: number,
  startScope: string | null,
  deviceId: string,
  result: RunnerMetaResponse,
  preserve: {
        workdirs: boolean;
        projectAliases: boolean;
        agents: boolean;
        providers: boolean;
        favorites: boolean;
        pluginEngines: boolean;
        remoteCatalogs: boolean;
      },
): void {
  if (runtime.scopeGeneration !== startGen) return;
  runtime.runnerMetaLiveVersion.set(
    deviceId,
    (runtime.runnerMetaLiveVersion.get(deviceId) ?? 0) + 1,
  );
  runtime.runnerMetaMemCache.set(deviceId, result);
  if (!startScope || runtime.activeScope !== startScope) return;
  if (runtime.activeScopeModelNameGens?.scope === startScope) {
    recordRunnerMetaModelNames(startScope, result, {
      deviceId,
      expectedGenerations: runtime.activeScopeModelNameGens.gens,
      replaceRemoteCatalogs: !preserve.remoteCatalogs,
    });
  }
  const { projectAliases: persistedAliases, ...metaWithoutAliases } = result;
  const writeAliases = !preserve.projectAliases && persistedAliases !== undefined;
  const aliasFpKey = `${startScope}::${deviceId}::projectAliases`;
  const nextAliasFp = writeAliases ? JSON.stringify(persistedAliases) : null;
  const orderFpKey = `${startScope}::${deviceId}::projectOrder`;
  const confirmedOrder = runtime.deviceConfigs.peekConfirmedProjectOrder(deviceId);
  const nextOrderFp = confirmedOrder ? JSON.stringify(confirmedOrder) : null;
  const writeOrder = nextOrderFp !== null && runtime.lastPersistedRunnerMetaFp.get(orderFpKey) !== nextOrderFp;
  const allOtherMetaUnconfirmed =
    preserve.workdirs &&
    preserve.agents &&
    preserve.providers &&
    preserve.favorites &&
    preserve.pluginEngines &&
    preserve.remoteCatalogs;
  if (allOtherMetaUnconfirmed && writeAliases && nextAliasFp !== null) {
    const aliasChanged = runtime.lastPersistedRunnerMetaFp.get(aliasFpKey) !== nextAliasFp;
    if (aliasChanged || writeOrder) {
      if (writeOrder && nextOrderFp !== null) runtime.lastPersistedRunnerMetaFp.set(orderFpKey, nextOrderFp);
      void runtime.localCache
        .putRunnerMeta(startScope, deviceId, {
          projectAliases: persistedAliases,
          ...(writeOrder && confirmedOrder ? { projectOrder: confirmedOrder } : {}),
        })
        .then((ok) => {
          if (ok && runtime.scopeGeneration === startGen && runtime.activeScope === startScope) {
            runtime.lastPersistedRunnerMetaFp.set(aliasFpKey, nextAliasFp);
          } else if (!ok && runtime.lastPersistedRunnerMetaFp.get(orderFpKey) === nextOrderFp) {
            runtime.lastPersistedRunnerMetaFp.delete(orderFpKey);
          }
        });
    }
    return;
  }
  const metaFpKey = `${startScope}::${deviceId}::modal`;
  const metaFp = JSON.stringify({
    result: metaWithoutAliases,
    preserveMetaWorkdirs: preserve.workdirs,
    preserveMetaAgents: preserve.agents,
    preserveMetaProviders: preserve.providers,
    preserveMetaFavorites: preserve.favorites,
    preserveMetaPluginEngines: preserve.pluginEngines,
    preserveMetaRemoteCatalogs: preserve.remoteCatalogs,
  });
  const modalMetaChanged = runtime.lastPersistedRunnerMetaFp.get(metaFpKey) !== metaFp;
  const aliasChanged =
    nextAliasFp !== null && runtime.lastPersistedRunnerMetaFp.get(aliasFpKey) !== nextAliasFp;
  if (modalMetaChanged || aliasChanged || writeOrder) {
    if (writeOrder && nextOrderFp !== null) runtime.lastPersistedRunnerMetaFp.set(orderFpKey, nextOrderFp);
    void runtime.localCache
      .putRunnerMeta(startScope, deviceId, {
        meta: metaWithoutAliases,
        preserveMetaWorkdirs: preserve.workdirs,
        preserveMetaAgents: preserve.agents,
        preserveMetaProviders: preserve.providers,
        preserveMetaFavorites: preserve.favorites,
        preserveMetaPluginEngines: preserve.pluginEngines,
        preserveMetaRemoteCatalogs: preserve.remoteCatalogs,
        ...(writeAliases ? { projectAliases: persistedAliases } : {}),
        ...(writeOrder && confirmedOrder ? { projectOrder: confirmedOrder } : {}),
      })
      .then((ok) => {
        if (ok && runtime.scopeGeneration === startGen && runtime.activeScope === startScope) {
          runtime.lastPersistedRunnerMetaFp.set(metaFpKey, metaFp);
          if (nextAliasFp !== null) {
            runtime.lastPersistedRunnerMetaFp.set(aliasFpKey, nextAliasFp);
          }
        } else if (!ok && writeOrder && runtime.lastPersistedRunnerMetaFp.get(orderFpKey) === nextOrderFp) {
          runtime.lastPersistedRunnerMetaFp.delete(orderFpKey);
        }
      });
  }
}

export async function listSlashCommands(runtime: BrowserRuntimeContext, params: ListSlashCommandsParams): Promise<ListSlashCommandsResult> {
  return runtime.runOrProxy(
    'listSlashCommands',
    [params],
    () => listSlashCommandsLocal(runtime, params),
    { retryOnFailover: true },
  );
}

async function listSlashCommandsLocal(runtime: BrowserRuntimeContext, params: ListSlashCommandsParams): Promise<ListSlashCommandsResult> {
  const executorId = params.executorId.trim();
  if (!executorId) return { commands: [] };
  const pluginEngineActive = Boolean(params.pluginEngineActive);
  const normalizedAgentKind = normalizeAgentKindToHarness(params.agentKind) ?? 'claude-code';
  const workingDir = params.workingDir?.trim() || undefined;
  const sessionId = params.sessionId?.trim() || undefined;
  const isRemoteSession = Boolean(params.remoteHostId?.trim());
  const agentDeviceId = params.agentDeviceId?.trim() || undefined;
  const pluginEngineSkillsListed =
    pluginEngineActive && (!agentDeviceId || agentDeviceId === executorId);
  const skipAgentCommands = pluginEngineActive;
  const skipAgentSkills = isRemoteSession || (pluginEngineActive && !pluginEngineSkillsListed);
  const skillAgentKind = pluginEngineActive ? 'acp' : normalizedAgentKind;

  type BuiltinRes = {
    success?: boolean;
    commands?: unknown[];
    runtimeStatus?: unknown;
  };
  type SkillRes = {
    success?: boolean;
    skills?: unknown[];
  };

  const builtinP: Promise<BuiltinRes> = skipAgentCommands
    ? Promise.resolve({ success: true, commands: [] })
    : runtime.controller
        .invoke<BuiltinRes>(executorId, 'maker:list-agent-commands', [
          normalizedAgentKind,
          {
            ...(sessionId ? { sessionId } : {}),
            allowManagedPiPackagePreview: !isRemoteSession,
          },
        ])
        .catch(() => ({ success: false }));

  const skillParams: Record<string, unknown> = {
    ...(workingDir ? { workingDir } : {}),
    ...(params.forceReload === true ? { forceReload: true } : {}),
    ...(sessionId ? { sessionId } : {}),
  };

  const skillP: Promise<SkillRes> = skipAgentSkills
    ? Promise.resolve({ success: true, skills: [] })
    : runtime.controller
        .invoke<SkillRes>(executorId, 'maker:list-agent-skills', [skillAgentKind, skillParams])
        .catch(() => ({ success: false }));

  const [builtinRes, skillRes] = await Promise.all([builtinP, skillP]);
  const builtinOk = skipAgentCommands || Boolean(builtinRes?.success);
  const skillOk = skipAgentSkills || Boolean(skillRes?.success);
  const agentBuiltin =
    builtinRes?.success && Array.isArray(builtinRes.commands)
      ? normalizeAgentBuiltinCommands(builtinRes.commands)
      : [];
  const agentSkill =
    skillRes?.success && Array.isArray(skillRes.skills)
      ? normalizeAgentSkillCommands(skillRes.skills)
      : [];
  const piRuntimeStatus =
    !skipAgentCommands && builtinOk && normalizedAgentKind === 'pi'
      ? normalizePiRuntimeStatus(builtinRes?.runtimeStatus)
      : undefined;

  return {
    commands: mergeSlashCommands([], agentBuiltin, agentSkill),
    ...(piRuntimeStatus ? { piRuntimeStatus } : {}),
    agentBuiltin,
    agentSkill,
    builtinOk,
    skillOk,
  };
}

export async function resolveInteraction(runtime: BrowserRuntimeContext, executorId: string, requestId: string, decision: unknown): Promise<void> {
  return runtime.runOrProxy('resolveInteraction', [executorId, requestId, decision], async () => {
    const sessionId = runtime.liveThreads.findSessionIdForInteraction(executorId, requestId);
    await runtime.controller.invoke(executorId, 'maker:resolve-interaction', [requestId, decision]);
    if (sessionId && shouldOptimisticallyDropInteraction(decision)) {
      const dismissedData = {
        deviceId: executorId,
        channel: 'maker:interaction-dismissed',
        payload: { requestId, sessionId },
      };
      const dismissed = readRemotePush(dismissedData);
      const liveSnap = dismissed ? runtime.liveThreads.applyRemotePush(dismissed) : null;
      if (liveSnap) {
        runtime.emitLocal({ type: 'thread-live-state', data: liveSnap });
      }
      runtime.emit({ type: 'remote-push', data: dismissedData });
    }
  });
}

export interface InFlightUsageRead<T> {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
}

function coalesceUsageRead<T>(
  map: Map<string, InFlightUsageRead<T>>,
  activeControllers: Set<AbortController> | undefined,
  key: string,
  start: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(createRuntimeError('Aborted', { name: 'AbortError', code: 'ABORTED' }));
  }
  let flight = map.get(key);
  if (!flight) {
    const controller = new AbortController();
    activeControllers?.add(controller);
    const created: InFlightUsageRead<T> = {
      promise: Promise.resolve() as Promise<T>,
      controller,
      waiters: 0,
    };
    const raw = start(controller.signal);
    created.promise = new Promise<T>((resolve, reject) => {
      const onCancel = (): void => {
        reject(createRuntimeError('Aborted', { name: 'AbortError', code: 'ABORTED' }));
      };
      if (controller.signal.aborted) {
        onCancel();
        void raw.catch(() => undefined);
        return;
      }
      controller.signal.addEventListener('abort', onCancel, { once: true });
      raw.then(
        (value) => {
          controller.signal.removeEventListener('abort', onCancel);
          resolve(value);
        },
        (error) => {
          controller.signal.removeEventListener('abort', onCancel);
          reject(error);
        },
      );
    }).finally(() => {
      activeControllers?.delete(controller);
      if (map.get(key) === created) map.delete(key);
    });
    map.set(key, created);
    flight = created;
  }
  const active = flight;
  active.waiters += 1;
  if (!signal) {
    return active.promise.finally(() => {
      active.waiters = Math.max(0, active.waiters - 1);
    });
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const release = (): boolean => {
      if (settled) return false;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      active.waiters = Math.max(0, active.waiters - 1);
      return true;
    };
    const onAbort = (): void => {
      if (!release()) return;
      if (active.waiters === 0) {
        if (map.get(key) === active) map.delete(key);
        active.controller.abort();
      }
      reject(createRuntimeError('Aborted', { name: 'AbortError', code: 'ABORTED' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    active.promise.then(
      (value) => {
        if (release()) resolve(value);
      },
      (error) => {
        if (release()) reject(error);
      },
    );
  });
}

export function cancelInFlightUsageReads(runtime: BrowserRuntimeContext): void {
  if (runtime.activeUsageReadControllers) {
    for (const controller of [...runtime.activeUsageReadControllers]) controller.abort();
    runtime.activeUsageReadControllers.clear();
  }
  if (runtime.inFlightProviderUsageReads) {
    for (const flight of runtime.inFlightProviderUsageReads.values()) flight.controller.abort();
    runtime.inFlightProviderUsageReads.clear();
  }
  if (runtime.inFlightUsageOverviewReads) {
    for (const flight of runtime.inFlightUsageOverviewReads.values()) flight.controller.abort();
    runtime.inFlightUsageOverviewReads.clear();
  }
}

export async function readProviderUsage(runtime: BrowserRuntimeContext, deviceId: string, signal?: AbortSignal): Promise<ProviderUsageDeviceRead> {
  return runtime.runOrProxy(
    'readProviderUsage',
    [deviceId],
    () =>
      coalesceUsageRead(
        runtime.inFlightProviderUsageReads,
        runtime.activeUsageReadControllers,
        deviceId,
        async (sharedSignal) => {
          const invoke = runtime.usageInvoke(sharedSignal);
          void runtime.controller.subscribe?.(deviceId, ['sessions'])?.catch(() => undefined);
          const providers = await usageProviderList(runtime, deviceId, sharedSignal);
          return readDeviceProviderUsage({
            invoke,
            device: { id: deviceId, name: deviceId },
            providers,
            nowMs: Date.now(),
          });
        },
        signal,
      ),
    { retryOnFailover: true, ...(signal ? { signal } : {}) },
  );
}

export function usageInvoke(runtime: BrowserRuntimeContext, signal?: AbortSignal): (deviceId: string, channel: string, args: unknown[]) => Promise<unknown> {
  return (deviceId, channel, args) => {
    if (signal?.aborted) {
      return Promise.reject(createRuntimeError('Aborted', { name: 'AbortError', code: 'ABORTED' }));
    }
    return runtime.controller.invoke(deviceId, channel, args);
  };
}

async function usageProviderList(runtime: BrowserRuntimeContext, deviceId: string, signal?: AbortSignal): Promise<readonly unknown[]> {
  const live = runtime.deviceConfigs.peekLiveProviders(deviceId);
  if (live) return live;
  const cached = runtime.usageProviderLists.get(deviceId);
  if (cached && Date.now() - cached.at < USAGE_PROVIDER_LIST_TTL_MS) return cached.providers;
  if (signal?.aborted) {
    throw createRuntimeError('Aborted', { name: 'AbortError', code: 'ABORTED' });
  }
  const scopeGen = runtime.scopeGeneration;
  const linkGen = runtime.usageProviderListGen.get(deviceId) ?? 0;
  const providers = await runtime.deviceConfigs.fetchProviderList(deviceId);
  if (!providers) {
    throw createRuntimeError('Provider list unavailable', { code: 'PROVIDERS_UNAVAILABLE' });
  }
  if (scopeGen === runtime.scopeGeneration && linkGen === (runtime.usageProviderListGen.get(deviceId) ?? 0)) {
    runtime.usageProviderLists.set(deviceId, { providers, at: Date.now() });
  }
  return providers;
}

export function invalidateUsageProviderList(runtime: BrowserRuntimeContext, deviceId: string): void {
  runtime.usageProviderLists.delete(deviceId);
  runtime.usageProviderListGen.set(deviceId, (runtime.usageProviderListGen.get(deviceId) ?? 0) + 1);
  runtime.inFlightProviderUsageReads?.delete(deviceId);
}

export async function readUsageOverview(runtime: BrowserRuntimeContext, deviceId: string, signal?: AbortSignal): Promise<UsageOverview | null> {
  return runtime.runOrProxy(
    'readUsageOverview',
    [deviceId],
    () =>
      coalesceUsageRead(
        runtime.inFlightUsageOverviewReads,
        runtime.activeUsageReadControllers,
        deviceId,
        (sharedSignal) => readDeviceUsageOverview(runtime.usageInvoke(sharedSignal), deviceId),
        signal,
      ),
    { retryOnFailover: true, ...(signal ? { signal } : {}) },
  );
}
