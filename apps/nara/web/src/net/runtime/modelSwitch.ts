import type { BrowserRuntimeContext } from './context';
import { createRuntimeError } from './helpers';
import { CONTEXT_WINDOW_CONFIRMATION_ERROR_CODE } from '../../runtimeErrorCodes';
import { parseThreadKey } from '../../threadKey';
import {
  normalizeModelSpeed,
  planThreadModelSwitch,
  type ThreadModelRoute,
} from '../../modelPickerPure';
import type {
  AuthoritativeThreadModelRoute,
  SwitchThreadModelPayload,
  SwitchThreadModelResult,
  UnifiedThread,
  ThreadModelSwitchIntent,
} from '../../types';

export function recordSessionModelFields(
  runtime: BrowserRuntimeContext,
  threadId: string,
  patch: Record<string, unknown>,
  opts?: { fromHost?: boolean },
): void {
  const modelFields = ['agentKind', 'model', 'providerId', 'agentDeviceId', 'effort', 'fastMode', 'permissionMode'] as const;
  const presentFields = modelFields.filter((field) => field in patch && patch[field] !== undefined);
  if (presentFields.length === 0) return;
  const nextSeq = (runtime.sessionModelMutationSeq.get(threadId) ?? 0) + 1;
  runtime.sessionModelMutationSeq.set(threadId, nextSeq);
  if (opts?.fromHost) {
    runtime.sessionModelPatchVersion.set(
      threadId,
      (runtime.sessionModelPatchVersion.get(threadId) ?? 0) + 1,
    );
    let hostFieldMap = runtime.sessionModelHostFieldPatchVersion.get(threadId);
    if (!hostFieldMap) {
      hostFieldMap = new Map();
      runtime.sessionModelHostFieldPatchVersion.set(threadId, hostFieldMap);
    }
    for (const field of presentFields) {
      hostFieldMap.set(field, (hostFieldMap.get(field) ?? 0) + 1);
    }
  }
  let fieldMap = runtime.sessionModelFieldVersions.get(threadId);
  if (!fieldMap) {
    fieldMap = new Map();
    runtime.sessionModelFieldVersions.set(threadId, fieldMap);
  }
  for (const field of presentFields) {
    fieldMap.set(field, { version: nextSeq, value: patch[field] });
  }
}

export function syncSessionModelFieldsFromRead(
  runtime: BrowserRuntimeContext,
  threadId: string,
  snapshot: Record<string, unknown> | null,
  startModelMutationSeq: number,
): void {
  if (!snapshot || typeof snapshot !== 'object') return;
  const fieldMap = runtime.sessionModelFieldVersions.get(threadId);
  if (!fieldMap || fieldMap.size === 0) return;
  const modelFields = ['agentKind', 'model', 'providerId', 'agentDeviceId', 'effort', 'fastMode', 'permissionMode'] as const;
  for (const field of modelFields) {
    const existing = fieldMap.get(field);
    if (existing && existing.version > startModelMutationSeq) {
      continue;
    }
    if (field in snapshot && snapshot[field] !== undefined) {
      fieldMap.set(field, { version: startModelMutationSeq, value: snapshot[field] });
    } else if (existing) {
      fieldMap.delete(field);
    }
  }
}

export function mergeNewerModelFieldsIntoThread(runtime: BrowserRuntimeContext, thread: UnifiedThread, startModelMutationSeq: number): UnifiedThread {
  if ((runtime.sessionModelMutationSeq.get(thread.id) ?? 0) === startModelMutationSeq) {
    return thread;
  }
  const fieldMap = runtime.sessionModelFieldVersions.get(thread.id);
  if (!fieldMap || fieldMap.size === 0) return thread;
  let merged: UnifiedThread | null = null;
  const ensureClone = () => {
    if (!merged) merged = { ...thread };
    return merged;
  };
  const asNullableString = (value: unknown): string | null =>
    typeof value === 'string' && value.trim() ? value.trim() : null;

  for (const [field, entry] of fieldMap.entries()) {
    if (entry.version <= startModelMutationSeq) continue;
    if (field === 'agentKind') {
      ensureClone().agentKind = asNullableString(entry.value);
    } else if (field === 'model') {
      ensureClone().model = asNullableString(entry.value);
    } else if (field === 'providerId') {
      ensureClone().providerId = asNullableString(entry.value);
    } else if (field === 'agentDeviceId') {
      ensureClone().agentDeviceId = asNullableString(entry.value);
    } else if (field === 'effort') {
      ensureClone().effort = asNullableString(entry.value);
    } else if (field === 'fastMode') {
      ensureClone().fastMode = normalizeModelSpeed(entry.value);
    } else if (field === 'permissionMode') {
      ensureClone().permissionMode = asNullableString(entry.value);
    }
  }
  return merged ?? thread;
}

export function mergeNewerModelFieldsIntoSession(
  runtime: BrowserRuntimeContext,
  threadId: string,
  session: Record<string, unknown> | null,
  startModelMutationSeq: number,
): Record<string, unknown> | null {
  if (!session || typeof session !== 'object') return session;
  if ((runtime.sessionModelMutationSeq.get(threadId) ?? 0) === startModelMutationSeq) {
    return session;
  }
  const fieldMap = runtime.sessionModelFieldVersions.get(threadId);
  if (!fieldMap || fieldMap.size === 0) return session;
  let merged: Record<string, unknown> | null = null;
  for (const [field, entry] of fieldMap.entries()) {
    if (entry.version > startModelMutationSeq) {
      if (!merged) merged = { ...session };
      merged[field] = entry.value;
    }
  }
  return merged ?? session;
}

function applyCommittedThreadModelLocally(
  runtime: BrowserRuntimeContext,
  threadId: string,
  patch: {
        agentKind?: string;
        model?: string;
        providerId?: string | null;
        agentDeviceId?: string | null;
        effort?: string | null;
        fastMode?: boolean | 'ultrafast';
        permissionMode?: string | null;
      },
): void {
  const parsed = parseThreadKey(threadId);
  if (!parsed) return;
  runtime.recordSessionModelFields(threadId, patch);
  const cachedThread = runtime.aggregator.getCachedThread(threadId);
  if (cachedThread) {
    if (patch.agentKind !== undefined) cachedThread.agentKind = patch.agentKind;
    if (patch.model !== undefined) cachedThread.model = patch.model;
    if (patch.providerId !== undefined) cachedThread.providerId = patch.providerId;
    if (patch.agentDeviceId !== undefined) cachedThread.agentDeviceId = patch.agentDeviceId;
    if (patch.effort !== undefined) cachedThread.effort = patch.effort;
    if (patch.fastMode !== undefined) cachedThread.fastMode = patch.fastMode;
    if (patch.permissionMode !== undefined) cachedThread.permissionMode = patch.permissionMode;
  }
  const existing = runtime.threadMessagesMemCache.get(threadId);
  if (existing?.session && typeof existing.session === 'object') {
    const nextSession: Record<string, unknown> = { ...existing.session };
    if (patch.agentKind !== undefined) nextSession.agentKind = patch.agentKind;
    if (patch.model !== undefined) nextSession.model = patch.model;
    if (patch.providerId !== undefined) nextSession.providerId = patch.providerId;
    if (patch.agentDeviceId !== undefined) nextSession.agentDeviceId = patch.agentDeviceId;
    if (patch.effort !== undefined) nextSession.effort = patch.effort;
    if (patch.fastMode !== undefined) nextSession.fastMode = patch.fastMode;
    if (patch.permissionMode !== undefined) nextSession.permissionMode = patch.permissionMode;
    const updated = { ...existing, session: nextSession };
    runtime.setMemThreadMessages(threadId, updated);
    const scope = runtime.activeScope;
    if (scope) {
      runtime.persistThreadMessagesIfChanged(scope, runtime.scopeGeneration, threadId, updated);
    }
  }
}

export async function setThreadPermissionMode(runtime: BrowserRuntimeContext, threadId: string, mode: string): Promise<{ hostPatchedDuringSwitch: boolean }> {
  return runtime.runOrProxy('setThreadPermissionMode', [threadId, mode], async () => {
    const parsed = runtime.requireThreadKey(threadId);
    const normalized = mode.trim();
    if (!normalized) throw new Error('Invalid permission mode');
    const permVerBefore =
      runtime.sessionModelFieldVersions.get(threadId)?.get('permissionMode')?.version ?? 0;
    await runtime.controller.invoke(parsed.executorId, 'maker:set-permission-mode', [
      parsed.sessionId,
      normalized,
    ]);
    const patched =
      (runtime.sessionModelFieldVersions.get(threadId)?.get('permissionMode')?.version ?? 0) !==
      permVerBefore;
    if (!patched) {
      applyCommittedThreadModelLocally(runtime, threadId, { permissionMode: normalized });
    }
    runtime.emit({ type: 'threads-changed', data: { reason: 'set-permission-mode', threadId } });
    return { hostPatchedDuringSwitch: patched };
  });
}

export async function switchThreadModel(
  runtime: BrowserRuntimeContext,
  threadId: string,
  payload: SwitchThreadModelPayload,
  opts?: {
        current?: ThreadModelRoute;
        pendingIntent?: ThreadModelSwitchIntent | null;
      },
): Promise<SwitchThreadModelResult> {
  return runtime.runOrProxy('switchThreadModel', [threadId, payload, opts], async () => {
    const result = await switchThreadModelLocal(runtime, threadId, payload, opts);
    if (result.kind !== 'noop') {
      runtime.emit({ type: 'threads-changed', data: { reason: 'switch-model', threadId } });
    }
    return result;
  });
}

async function switchThreadModelLocal(
  runtime: BrowserRuntimeContext,
  threadId: string,
  payload: SwitchThreadModelPayload,
  opts?: {
        current?: ThreadModelRoute;
        pendingIntent?: ThreadModelSwitchIntent | null;
      },
): Promise<SwitchThreadModelResult> {
  const parsed = runtime.requireThreadKey(threadId);
  const cachedThread = runtime.aggregator.getCachedThread(threadId);
  const cachedSession = runtime.threadMessagesMemCache.get(threadId)?.session ?? null;
  const liveFields = runtime.sessionModelFieldVersions.get(threadId);
  const readLiveString = (field: 'agentKind' | 'model' | 'providerId' | 'agentDeviceId' | 'effort') => {
    if (!liveFields?.has(field)) return { present: false as const, value: null };
    const raw = liveFields.get(field)?.value;
    return {
      present: true as const,
      value: typeof raw === 'string' && raw.trim() ? raw.trim() : null,
    };
  };
  const liveAgentKind = readLiveString('agentKind');
  const liveModel = readLiveString('model');
  const liveProviderId = readLiveString('providerId');
  const liveAgentDeviceId = readLiveString('agentDeviceId');
  const liveEffort = readLiveString('effort');
  const hasLiveFastMode = Boolean(liveFields?.has('fastMode'));
  const committed: ThreadModelRoute = {
    agentKind:
      (liveAgentKind.present ? liveAgentKind.value : undefined) ??
      opts?.current?.agentKind ??
      (typeof cachedSession?.agentKind === 'string' ? cachedSession.agentKind : null) ??
      cachedThread?.agentKind ??
      null,
    model:
      (liveModel.present ? liveModel.value : undefined) ??
      opts?.current?.model ??
      (typeof cachedSession?.model === 'string' ? cachedSession.model : null) ??
      cachedThread?.model ??
      null,
    providerId: liveProviderId.present
      ? liveProviderId.value
      : opts?.current?.providerId !== undefined
        ? opts.current.providerId
        : typeof cachedSession?.providerId === 'string'
          ? cachedSession.providerId
          : (cachedThread?.providerId ?? null),
    agentDeviceId: liveAgentDeviceId.present
      ? liveAgentDeviceId.value
      : opts?.current?.agentDeviceId !== undefined
        ? opts.current.agentDeviceId
        : typeof cachedSession?.agentDeviceId === 'string'
          ? cachedSession.agentDeviceId
          : (cachedThread?.agentDeviceId ?? null),
    effort: liveEffort.present
      ? liveEffort.value
      : opts?.current?.effort !== undefined
        ? opts.current.effort
        : typeof cachedSession?.effort === 'string'
          ? cachedSession.effort
          : (cachedThread?.effort ?? null),
    fastMode: hasLiveFastMode
      ? normalizeModelSpeed(liveFields!.get('fastMode')!.value)
      : opts?.current?.fastMode !== undefined
        ? opts.current.fastMode
        : cachedSession && 'fastMode' in cachedSession
          ? normalizeModelSpeed(cachedSession.fastMode)
          : (cachedThread?.fastMode ?? false),
  };

  const plan = planThreadModelSwitch({
    committed,
    pendingIntent: opts?.pendingIntent ?? null,
    target: payload,
    localDeviceId: parsed.executorId,
  });

  if (plan.kind === 'noop') {
    return {
      deferred: false,
      kind: 'noop',
      intent: opts?.pendingIntent ?? null,
    };
  }

  const patchVerBefore = runtime.sessionModelPatchVersion.get(threadId) ?? 0;
  const hostPatched = () =>
    (runtime.sessionModelPatchVersion.get(threadId) ?? 0) !== patchVerBefore;
  const hostFieldVer = (
    field: 'agentKind' | 'model' | 'providerId' | 'agentDeviceId' | 'effort' | 'fastMode',
  ) => runtime.sessionModelHostFieldPatchVersion.get(threadId)?.get(field) ?? 0;
  const hostFieldVersBefore = {
    agentKind: hostFieldVer('agentKind'),
    model: hostFieldVer('model'),
    providerId: hostFieldVer('providerId'),
    agentDeviceId: hostFieldVer('agentDeviceId'),
    effort: hostFieldVer('effort'),
    fastMode: hostFieldVer('fastMode'),
  };
  const hostFieldPatched = (
    field: 'agentKind' | 'model' | 'providerId' | 'agentDeviceId' | 'effort' | 'fastMode',
  ) => hostFieldVer(field) !== hostFieldVersBefore[field];
  const hostRoutePatched = () =>
    hostFieldPatched('agentKind') ||
    hostFieldPatched('model') ||
    hostFieldPatched('providerId') ||
    hostFieldPatched('agentDeviceId');
  const readAuthoritativeRoute = (): AuthoritativeThreadModelRoute => {
    const currentLive = runtime.sessionModelFieldVersions.get(threadId);
    const currentCachedThread = runtime.aggregator.getCachedThread(threadId);
    const currentCachedSession = runtime.threadMessagesMemCache.get(threadId)?.session ?? null;
    const readField = (
      field: 'agentKind' | 'model' | 'providerId' | 'agentDeviceId',
    ): string | null => {
      if (currentLive?.has(field)) {
        const raw = currentLive.get(field)?.value;
        return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
      }
      if (
        currentCachedSession &&
        field in currentCachedSession &&
        currentCachedSession[field] !== undefined
      ) {
        const raw = currentCachedSession[field];
        return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
      }
      if (currentCachedThread && currentCachedThread[field] !== undefined) {
        const raw = currentCachedThread[field];
        return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
      }
      return committed[field] ?? null;
    };
    return {
      model: readField('model'),
      providerId: readField('providerId'),
      agentDeviceId: readField('agentDeviceId'),
      agentKind: readField('agentKind'),
    };
  };

  if (plan.kind === 'set-effort') {
    await runtime.controller.invoke(parsed.executorId, 'maker:set-effort', [
      parsed.sessionId,
      plan.effort!,
      { taskChoice: true },
    ]);
    const patched = hostPatched();
    if (!patched) {
      applyCommittedThreadModelLocally(runtime, threadId, { effort: plan.effort });
    }
    return { deferred: false, hostPatchedDuringSwitch: patched, kind: 'set-effort', intent: null };
  }

  if (plan.kind === 'set-fast-mode') {
    await runtime.controller.invoke(parsed.executorId, 'maker:set-fast-mode', [
      parsed.sessionId,
      plan.fastMode,
    ]);
    const patched = hostPatched();
    if (!patched) {
      applyCommittedThreadModelLocally(runtime, threadId, { fastMode: plan.fastMode });
    }
    return { deferred: false, hostPatchedDuringSwitch: patched, kind: 'set-fast-mode', intent: null };
  }

  if (plan.kind === 'set-model') {
    let expectedRevision: number | null = null;
    if (plan.cancelPendingIntentFirst) {
      const cancelRes = await runtime.controller.invoke<
        {
          switched?: boolean;
          sameEngineRevision?: number;
          sameEngineSuperseded?: boolean;
        } | null
      >(parsed.executorId, 'maker:switch-session-agent', [
        parsed.sessionId,
        'acp',
        plan.model,
        plan.providerId,
        plan.effort,
        false,
      ]);
      if (cancelRes?.sameEngineSuperseded === true) {
        return {
          deferred: false,
          superseded: true,
          kind: 'set-model',
          intent: opts?.pendingIntent ?? null,
        };
      }
      if (plan.sameCommittedAcpRoute) {
        const patched = hostRoutePatched();
        return {
          deferred: false,
          hostPatchedDuringSwitch: patched,
          ...(patched ? { authoritativeRoute: readAuthoritativeRoute() } : {}),
          kind: 'set-model',
          intent: null,
        };
      }
      expectedRevision =
        typeof cancelRes?.sameEngineRevision === 'number' ? cancelRes.sameEngineRevision : null;
    }

    const result = await runtime.controller.invoke<
      { deferred?: boolean; superseded?: boolean } | Record<string, unknown> | undefined
    >(parsed.executorId, 'maker:set-model', [
      parsed.sessionId,
      plan.model,
      plan.providerId,
      expectedRevision,
      {
        effort: plan.effort,
        fastMode: plan.fastMode,
      },
    ]);
    if (
      result !== null &&
      typeof result === 'object' &&
      ('contextWindowConfirmationRequired' in result || 'contextTokensForConfirmation' in result)
    ) {
      throw createRuntimeError(CONTEXT_WINDOW_CONFIRMATION_ERROR_CODE,
        { code: CONTEXT_WINDOW_CONFIRMATION_ERROR_CODE },
      );
    }
    if (result && typeof result === 'object' && result.superseded === true) {
      return {
        deferred: false,
        superseded: true,
        kind: 'set-model',
        intent: opts?.pendingIntent ?? null,
      };
    }
    const deferred = Boolean(result && typeof result === 'object' && result.deferred === true);
    if (deferred) {
      return {
        deferred: true,
        hostPatchedDuringSwitch: hostPatched(),
        kind: 'set-model',
        intent: {
          targetAgentKind: plan.targetAgentKind,
          model: plan.model,
          providerId: plan.providerId,
          ...(plan.effort ? { effort: plan.effort } : {}),
          fastMode: plan.fastMode,
          ...(plan.agentDeviceId !== null ? { agentDeviceId: plan.agentDeviceId } : {}),
        },
      };
    }
    const patched = hostRoutePatched();
    if (!patched) {
      applyCommittedThreadModelLocally(runtime, threadId, {
        agentKind: plan.targetAgentKind === 'claude-code' ? 'cc' : plan.targetAgentKind,
        model: plan.model,
        providerId: plan.providerId,
        ...(!hostFieldPatched('effort') ? { effort: plan.effort } : {}),
        ...(!hostFieldPatched('fastMode') ? { fastMode: plan.fastMode } : {}),
      });
    }
    return {
      deferred: false,
      hostPatchedDuringSwitch: patched,
      ...(patched ? { authoritativeRoute: readAuthoritativeRoute() } : {}),
      kind: 'set-model',
      intent: null,
    };
  }

  const switchArgs = plan.relocateAgentDevice
    ? [
        parsed.sessionId,
        plan.targetAgentKind,
        plan.model,
        plan.providerId,
        plan.effort,
        plan.fastMode,
        { agentDeviceId: plan.agentDeviceId },
      ]
    : [
        parsed.sessionId,
        plan.targetAgentKind,
        plan.model,
        plan.providerId,
        plan.effort,
        plan.fastMode,
      ];
  const result = await runtime.controller.invoke<
    {
      switched?: boolean;
      deferred?: boolean;
      sameEngineSuperseded?: boolean;
      preparation?: 'preparing' | 'failed';
      preparationError?: string;
    } | null
  >(parsed.executorId, 'maker:switch-session-agent', switchArgs);
  if (result?.sameEngineSuperseded === true) {
    return {
      deferred: false,
      superseded: true,
      kind: 'switch-agent',
      intent: opts?.pendingIntent ?? null,
    };
  }
  const deferred = result?.deferred !== false && result?.switched !== true;
  if (deferred) {
    const preparation =
      result?.preparation === 'preparing' || result?.preparation === 'failed'
        ? result.preparation
        : undefined;
    const preparationError =
      typeof result?.preparationError === 'string' && result.preparationError.trim()
        ? result.preparationError.trim().slice(0, 4000)
        : undefined;
    return {
      deferred: true,
      hostPatchedDuringSwitch: hostPatched(),
      kind: 'switch-agent',
      intent: {
        targetAgentKind: plan.targetAgentKind,
        model: plan.model,
        providerId: plan.providerId,
        ...(plan.effort ? { effort: plan.effort } : {}),
        fastMode: plan.fastMode,
        ...(plan.relocateAgentDevice ? { agentDeviceId: plan.agentDeviceId } : {}),
        ...(preparation ? { preparation } : {}),
        ...(preparationError ? { preparationError } : {}),
      },
    };
  }
  const patched = hostRoutePatched();
  if (!patched) {
    applyCommittedThreadModelLocally(runtime, threadId, {
      agentKind: plan.targetAgentKind === 'claude-code' ? 'cc' : plan.targetAgentKind,
      model: plan.model,
      providerId: plan.providerId,
      agentDeviceId: plan.agentDeviceId,
      ...(!hostFieldPatched('effort') ? { effort: plan.effort } : {}),
      ...(!hostFieldPatched('fastMode') ? { fastMode: plan.fastMode } : {}),
    });
  }
  return {
    deferred: false,
    hostPatchedDuringSwitch: patched,
    ...(patched ? { authoritativeRoute: readAuthoritativeRoute() } : {}),
    kind: 'switch-agent',
    intent: null,
  };
}
