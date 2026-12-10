import type { BrowserRuntimeContext } from './context';
import {
  ORCA_WORKER_ARCHIVE_INVOKE_TIMEOUT_MS,
  ORCA_WORKER_ARCHIVE_RPC_TIMEOUT_MS,
  LIST_SCHEDULES_RPC_TIMEOUT_MS,
  RUNNER_INVOKE_RPC_TIMEOUT_MS,
} from './constants';
import {
  DEVICE_REMOTE_SETTINGS_CHANNEL,
  ORCA_EXECUTION_DEVICES_CHANNEL,
} from '@cindy/device-link';
import {
  DEFAULT_ORCA_COLLABORATION_SETTINGS,
  parseOrcaCollaborationSettings,
  parseOrcaTeamWorkers,
  readOrcaCollabPolicy,
  readOrcaTeamLeadSessionId,
  type OrcaCollaborationSettings,
  type OrcaTeamWorker,
} from '@cindy/maker-shared/orca-team';
import { normalizeMobileAgentCapabilities } from '@cindy/maker-shared/agent-capabilities';
import {
  hasOrcaWorkerProjectFields,
  ORCA_WORKER_PROJECT_CONTEXT_CHANNEL,
  orcaWorkerProjectAllowed,
  orcaWorkerProjectUnsupportedError,
  parseOrcaWorkerProjectContext,
  parseOrcaWorkerProjectInfo,
  readOrcaWorkerProjectSupport as readOrcaWorkerProjectSupportFromCapabilities,
} from '../../orcaWorkerProject';
import { isDeviceMissingChannelError as deviceLacksChannel } from '../channelErrors';
import {
  DEVICE_MANAGE_INSECURE,
  DEVICE_MANAGE_OUTDATED,
  deviceManageError,
  parseDeviceManageReply,
  type DeviceManageCommand,
  type DeviceManageResult,
} from '../../mcpSettings';
import { makeThreadKey, parseThreadKey } from '../../threadKey';
import type {
  OrcaCollabPolicyResult,
  OrcaCreateWorkerOptions,
  OrcaEnableTeamOptions,
  OrcaExecutionDeviceOption,
  OrcaTeamMutationResult,
  OrcaWorkerProjectContext,
  OrcaWorkerProjectInfo,
  OrcaWorkerProjectSupport,
  OrcaUpdateWorkerOptions,
} from '../../types';

export async function listOrcaWorkers(runtime: BrowserRuntimeContext, leadThreadId: string): Promise<OrcaTeamWorker[]> {
  const parsed = parseThreadKey(leadThreadId);
  if (!parsed) return [];
  return runtime.runOrProxy(
    'listOrcaWorkers',
    [leadThreadId],
    async () => {
      const raw = await runtime.controller.invoke<unknown>(
        parsed.executorId,
        'local-db:orca-workflows:list-workers-by-lead',
        [parsed.sessionId],
      );
      return parseOrcaTeamWorkers(raw);
    },
    { retryOnFailover: true, timeoutMs: LIST_SCHEDULES_RPC_TIMEOUT_MS },
  );
}

export async function getOrcaLeadByWorkerThread(runtime: BrowserRuntimeContext, workerThreadId: string): Promise<string | null> {
  const parsed = parseThreadKey(workerThreadId);
  if (!parsed) return null;
  return runtime.runOrProxy(
    'getOrcaLeadByWorkerThread',
    [workerThreadId],
    async () => {
      const raw = await runtime.controller.invoke<unknown>(
        parsed.executorId,
        'local-db:orca-workflows:get-by-worker-session',
        [parsed.sessionId],
      );
      const leadSessionId = readOrcaTeamLeadSessionId(raw);
      return leadSessionId ? makeThreadKey(parsed.executorId, leadSessionId) : null;
    },
    { retryOnFailover: true, timeoutMs: LIST_SCHEDULES_RPC_TIMEOUT_MS },
  );
}

export async function manageDevice(runtime: BrowserRuntimeContext, deviceId: string, command: DeviceManageCommand): Promise<DeviceManageResult> {
  return runtime.runOrProxy(
    'manageDevice',
    [deviceId, command],
    async () => {
      let raw: unknown;
      try {
        raw = await runtime.controller.invoke<unknown>(
          deviceId,
          DEVICE_REMOTE_SETTINGS_CHANNEL,
          [{ op: 'command', command: { kind: 'manage', command } }],
          {
            noResultCache: true,
            checkCarrier: (carrier) => {
              if (!runtime.controller.isCarrierEndToEndEncrypted(deviceId, carrier)) {
                throw deviceManageError(DEVICE_MANAGE_INSECURE);
              }
            },
          },
        );
      } catch (err) {
        if (deviceLacksChannel(err)) throw deviceManageError(DEVICE_MANAGE_OUTDATED);
        throw err;
      }
      return parseDeviceManageReply(raw);
    },
    { timeoutMs: RUNNER_INVOKE_RPC_TIMEOUT_MS },
  );
}

export async function getOrcaCollaborationSettings(runtime: BrowserRuntimeContext, executorId: string): Promise<OrcaCollaborationSettings> {
  if (!executorId) return DEFAULT_ORCA_COLLABORATION_SETTINGS;
  return runtime.runOrProxy(
    'getOrcaCollaborationSettings',
    [executorId],
    async () => {
      const raw = await runtime.controller
        .invoke<unknown>(executorId, 'maker:collaboration-settings:get', [])
        .catch(() => null);
      return parseOrcaCollaborationSettings(raw);
    },
    { retryOnFailover: true },
  );
}

export async function getOrcaCollabPolicy(
  runtime: BrowserRuntimeContext,
  executorId: string,
  workspaceKind: 'project' | 'dialogue',
  workingDir?: string | null,
): Promise<OrcaCollabPolicyResult> {
  if (!executorId) return { enabled: false, unsupported: true };
  return runtime.runOrProxy(
    'getOrcaCollabPolicy',
    [executorId, workspaceKind, workingDir ?? null],
    async () => {
      try {
        const raw = await runtime.controller.invoke<unknown>(
          executorId,
          'maker:plugins:get-state',
          ['collab', workingDir ?? null, workspaceKind],
        );
        return readOrcaCollabPolicy(raw, workspaceKind);
      } catch {
        return { enabled: false, unsupported: true };
      }
    },
    { retryOnFailover: true },
  );
}

export async function listOrcaExecutionDevices(runtime: BrowserRuntimeContext, executorId: string): Promise<OrcaExecutionDeviceOption[]> {
  if (!executorId) return [];
  return runtime.runOrProxy(
    'listOrcaExecutionDevices',
    [executorId],
    async () => {
      const raw = await runtime.controller
        .invoke<unknown>(executorId, ORCA_EXECUTION_DEVICES_CHANNEL, [])
        .catch(() => null);
      const devices = (raw as { devices?: unknown } | null)?.devices;
      if (!Array.isArray(devices)) return [];
      const out: OrcaExecutionDeviceOption[] = [];
      for (const item of devices) {
        const row = item as Record<string, unknown> | null;
        if (!row || typeof row.deviceId !== 'string' || !row.deviceId) continue;
        out.push({
          deviceId: row.deviceId,
          name: typeof row.name === 'string' && row.name ? row.name : row.deviceId,
          platform: typeof row.platform === 'string' ? row.platform : null,
          supported: row.supported === true,
          ...(row.supportsAgentDevice === true ? { supportsAgentDevice: true } : {}),
          ...(row.supportsModelGroup === true ? { supportsModelGroup: true } : {}),
        });
      }
      return out;
    },
    { retryOnFailover: true },
  );
}

function extractDispatchReceipt(raw: Record<string, unknown> | null | undefined, taskRequested: boolean): {
  dispatched?: boolean;
  dispatchError?: string | null;
} {
  if (!raw) return {};
  const outcome =
    raw.dispatchOutcome && typeof raw.dispatchOutcome === 'object'
      ? (raw.dispatchOutcome as Record<string, unknown>)
      : null;
  const outcomeFailed = outcome?.ok === false || outcome?.status === 'failed';
  const dispatched =
    typeof raw.dispatched === 'boolean'
      ? raw.dispatched
      : outcomeFailed
        ? false
        : undefined;
  const failedToDispatch = outcomeFailed || (taskRequested && dispatched === false);
  const dispatchError = failedToDispatch
    ? (typeof outcome?.message === 'string' && outcome.message.trim()
        ? outcome.message.trim()
        : typeof outcome?.error === 'string' && outcome.error.trim()
          ? outcome.error.trim()
          : 'Initial task could not be dispatched')
    : null;
  return {
    ...(dispatched !== undefined ? { dispatched } : {}),
    ...(dispatchError ? { dispatchError } : {}),
  };
}

async function readOrcaWorkerHostCapabilities(runtime: BrowserRuntimeContext, executorId: string, agent: string | null): Promise<ReturnType<typeof normalizeMobileAgentCapabilities>> {
  let probeAgent: string | null = agent;
  if (!probeAgent) {
    const agentsRaw = await runtime.controller.invoke<unknown>(
      executorId,
      'maker:list-available-agents',
      [],
    );
    if (Array.isArray(agentsRaw)) {
      for (const entry of agentsRaw) {
        if (typeof entry === 'string' && entry.trim()) {
          probeAgent = entry.trim();
          break;
        }
        if (entry && typeof entry === 'object') {
          const obj = entry as Record<string, unknown>;
          if (obj.available === false) continue;
          const id =
            typeof obj.id === 'string'
              ? obj.id
              : typeof obj.kind === 'string'
                ? obj.kind
                : '';
          if (id.trim()) {
            probeAgent = id.trim();
            break;
          }
        }
      }
    }
  }
  const rawCap = probeAgent
    ? await runtime.controller.invoke<unknown>(executorId, 'maker:get-capabilities', [probeAgent])
    : null;
  return normalizeMobileAgentCapabilities(rawCap);
}

export async function readOrcaWorkerProjectSupport(runtime: BrowserRuntimeContext, executorId: string): Promise<OrcaWorkerProjectSupport> {
  if (!executorId) return { project: false, dialogue: false };
  return runtime.runOrProxy(
    'readOrcaWorkerProjectSupport',
    [executorId],
    async () => {
      try {
        return readOrcaWorkerProjectSupportFromCapabilities(
          await readOrcaWorkerHostCapabilities(runtime, executorId, null),
        );
      } catch {
        return { project: false, dialogue: false };
      }
    },
    { retryOnFailover: true },
  );
}

export async function getOrcaWorkerProjectContext(runtime: BrowserRuntimeContext, leadThreadId: string): Promise<OrcaWorkerProjectContext> {
  const parsed = runtime.requireThreadKey(leadThreadId);
  return runtime.runOrProxy(
    'getOrcaWorkerProjectContext',
    [leadThreadId],
    async () =>
      parseOrcaWorkerProjectContext(
        await runtime.controller.invoke<unknown>(parsed.executorId, ORCA_WORKER_PROJECT_CONTEXT_CHANNEL, [
          parsed.sessionId,
        ]),
      ),
    { retryOnFailover: true },
  );
}

export async function probeOrcaWorkerProject(runtime: BrowserRuntimeContext, leadThreadId: string, directory: string): Promise<OrcaWorkerProjectInfo> {
  const parsed = runtime.requireThreadKey(leadThreadId);
  return runtime.runOrProxy(
    'probeOrcaWorkerProject',
    [leadThreadId, directory],
    async () =>
      parseOrcaWorkerProjectInfo(
        await runtime.controller.invoke<unknown>(parsed.executorId, ORCA_WORKER_PROJECT_CONTEXT_CHANNEL, [
          parsed.sessionId,
          directory,
        ]),
      ),
    { retryOnFailover: true },
  );
}

async function assertOrcaWorkerCapabilities(
  runtime: BrowserRuntimeContext,
  executorId: string,
  agent: 'claude-code' | 'codex' | 'pi' | 'acp',
  placement: {
        executionDeviceId?: string;
        agentDeviceId?: string | null;
        modelGroup?: string;
        workingDir?: string;
        projectPath?: string;
        workerDialogue?: true;
      },
): Promise<void> {
  const projectRequested = hasOrcaWorkerProjectFields(placement);
  const probeAnyAgent =
    agent === 'acp' ||
    projectRequested ||
    Boolean(placement.modelGroup) ||
    Boolean(placement.executionDeviceId) ||
    typeof placement.agentDeviceId === 'string';
  let cap: ReturnType<typeof normalizeMobileAgentCapabilities>;
  try {
    cap = await readOrcaWorkerHostCapabilities(runtime, executorId, probeAnyAgent ? null : agent);
  } catch (err) {
    if (projectRequested) throw orcaWorkerProjectUnsupportedError();
    throw err;
  }
  if (!orcaWorkerProjectAllowed(readOrcaWorkerProjectSupportFromCapabilities(cap), placement)) {
    throw orcaWorkerProjectUnsupportedError();
  }
  if (cap?.supportsOrcaWorkerPermissionMode !== true) {
    throw new Error(
      '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] controlled device does not support Orca Worker permission mode',
    );
  }
  if (placement.modelGroup && cap?.supportsOrcaWorkerModelGroup !== true) {
    throw new Error(
      '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] controlled device does not support Worker model groups',
    );
  }
  if (
    placement.agentDeviceId !== undefined &&
    cap?.supportsOrcaWorkerAgentDevice !== true
  ) {
    throw new Error(
      '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] controlled device does not support choosing the Worker agent location',
    );
  }
}

export async function enableOrcaTeam(runtime: BrowserRuntimeContext, leadThreadId: string, options: OrcaEnableTeamOptions): Promise<OrcaTeamMutationResult> {
  const parsed = runtime.requireThreadKey(leadThreadId);
  return runtime.runOrProxy('enableOrcaTeam', [leadThreadId, options], async () => {
    await assertOrcaWorkerCapabilities(runtime, parsed.executorId, options.workerAgent, options);
    const raw = await runtime.controller.invoke<Record<string, unknown> | null>(
      parsed.executorId,
      'maker:session:enable-orca',
      [parsed.sessionId, options],
    );
    runtime.aggregator.applyRemotePush(parsed.executorId, 'local-db:sessions:patched', {
      sessionId: parsed.sessionId,
      patch: { orcaRole: 'lead' },
    });
    runtime.emit({
      type: 'orca-workers-changed',
      data: {
        executorId: parsed.executorId,
        leadSessionId: parsed.sessionId,
        leadThreadId,
      },
    });
    runtime.emit({ type: 'threads-changed', data: { reason: 'orca-enable', threadId: leadThreadId } });
    return {
      ok: true,
      workerId: typeof raw?.workerId === 'string' ? raw.workerId : undefined,
      workerSessionId: typeof raw?.workerSessionId === 'string' ? raw.workerSessionId : undefined,
      ...extractDispatchReceipt(raw, Boolean(options.delegateTask?.trim())),
    };
  });
}

export async function disableOrcaTeam(runtime: BrowserRuntimeContext, leadThreadId: string): Promise<void> {
  const parsed = runtime.requireThreadKey(leadThreadId);
  return runtime.runOrProxy('disableOrcaTeam', [leadThreadId], async () => {
    await runtime.controller.invoke(parsed.executorId, 'maker:session:disable-orca', [
      parsed.sessionId,
    ]);
    runtime.aggregator.applyRemotePush(parsed.executorId, 'local-db:sessions:patched', {
      sessionId: parsed.sessionId,
      patch: { orcaRole: null },
    });
    runtime.emit({
      type: 'orca-workers-changed',
      data: {
        executorId: parsed.executorId,
        leadSessionId: parsed.sessionId,
        leadThreadId,
      },
    });
    runtime.emit({ type: 'threads-changed', data: { reason: 'orca-disable', threadId: leadThreadId } });
  });
}

export async function createOrcaWorker(runtime: BrowserRuntimeContext, leadThreadId: string, options: OrcaCreateWorkerOptions): Promise<OrcaTeamMutationResult> {
  const parsed = runtime.requireThreadKey(leadThreadId);
  return runtime.runOrProxy('createOrcaWorker', [leadThreadId, options], async () => {
    await assertOrcaWorkerCapabilities(runtime, parsed.executorId, options.agent, options);
    const raw = await runtime.controller.invoke<Record<string, unknown> | null>(
      parsed.executorId,
      'maker:worker:create',
      [{ leadSessionId: parsed.sessionId, ...options }],
    );
    runtime.emit({
      type: 'orca-workers-changed',
      data: {
        executorId: parsed.executorId,
        leadSessionId: parsed.sessionId,
        leadThreadId,
      },
    });
    runtime.emit({ type: 'threads-changed', data: { reason: 'orca-worker-create', threadId: leadThreadId } });
    return {
      ok: true,
      workerId: typeof raw?.workerId === 'string' ? raw.workerId : undefined,
      workerSessionId: typeof raw?.workerSessionId === 'string' ? raw.workerSessionId : undefined,
      softLimitExceeded: raw?.softLimitExceeded === true,
      ...extractDispatchReceipt(raw, Boolean(options.initialTask?.trim())),
    };
  });
}

export async function switchOrcaWorkerFocus(runtime: BrowserRuntimeContext, leadThreadId: string, workerIdOrLabel: string): Promise<void> {
  const parsed = parseThreadKey(leadThreadId);
  if (!parsed) return;
  return runtime.runOrProxy(
    'switchOrcaWorkerFocus',
    [leadThreadId, workerIdOrLabel],
    async () => {
      await runtime.controller.invoke(parsed.executorId, 'maker:worker:switch-focus', [
        { leadSessionId: parsed.sessionId, workerIdOrLabel },
      ]);
    },
    { retryOnFailover: true },
  );
}

export async function acknowledgeOrcaWorkerDone(runtime: BrowserRuntimeContext, leadThreadId: string, workerId: string): Promise<void> {
  const parsed = parseThreadKey(leadThreadId);
  if (!parsed) return;
  return runtime.runOrProxy(
    'acknowledgeOrcaWorkerDone',
    [leadThreadId, workerId],
    async () => {
      try {
        await runtime.controller.invoke(parsed.executorId, 'maker:worker:acknowledge-done', [
          { leadSessionId: parsed.sessionId, workerId },
        ]);
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        const msg = err instanceof Error ? err.message : String(err ?? '');
        if (code === 'CHANNEL_NOT_ALLOWED' || /CHANNEL_NOT_ALLOWED/i.test(msg)) {
          return;
        }
        throw err;
      }
    },
    { retryOnFailover: true },
  );
}

export async function updateOrcaWorker(
  runtime: BrowserRuntimeContext,
  leadThreadId: string,
  workerId: string,
  patch: OrcaUpdateWorkerOptions,
): Promise<void> {
  const parsed = runtime.requireThreadKey(leadThreadId);
  return runtime.runOrProxy('updateOrcaWorker', [leadThreadId, workerId, patch], async () => {
    await runtime.controller.invoke(parsed.executorId, 'maker:worker:update', [
      {
        leadSessionId: parsed.sessionId,
        workerId,
        ...(patch.role !== undefined ? { role: patch.role } : {}),
        ...(patch.label !== undefined ? { label: patch.label } : {}),
      },
    ]);
    runtime.emit({
      type: 'orca-workers-changed',
      data: {
        executorId: parsed.executorId,
        leadSessionId: parsed.sessionId,
        leadThreadId,
      },
    });
  });
}

export async function archiveOrcaWorker(runtime: BrowserRuntimeContext, leadThreadId: string, workerId: string): Promise<void> {
  const parsed = runtime.requireThreadKey(leadThreadId);
  return runtime.runOrProxy('archiveOrcaWorker', [leadThreadId, workerId], async () => {
    try {
      await runtime.controller.invoke(
        parsed.executorId,
        'maker:worker:archive',
        [{ leadSessionId: parsed.sessionId, workerId }],
        { timeoutMs: ORCA_WORKER_ARCHIVE_INVOKE_TIMEOUT_MS },
      );
    } finally {
      runtime.emit({
        type: 'orca-workers-changed',
        data: {
          executorId: parsed.executorId,
          leadSessionId: parsed.sessionId,
          leadThreadId,
        },
      });
      runtime.emit({ type: 'threads-changed', data: { reason: 'orca-worker-archive', threadId: leadThreadId } });
    }
  }, { timeoutMs: ORCA_WORKER_ARCHIVE_RPC_TIMEOUT_MS });
}

export async function listBackgroundCommands(runtime: BrowserRuntimeContext, threadId: string): Promise<unknown> {
  return runtime.invokeOnThread(
    'listBackgroundCommands',
    [threadId],
    threadId,
    'maker:session-background-tasks:list',
    (sessionId) => [sessionId],
    { timeoutMs: RUNNER_INVOKE_RPC_TIMEOUT_MS },
  );
}

export async function readBackgroundCommandOutput(runtime: BrowserRuntimeContext, threadId: string, taskId: string): Promise<unknown> {
  return runtime.invokeOnThread(
    'readBackgroundCommandOutput',
    [threadId, taskId],
    threadId,
    'maker:background-task:output-tail',
    (sessionId) => [sessionId, taskId],
    { timeoutMs: RUNNER_INVOKE_RPC_TIMEOUT_MS },
  );
}

export async function stopBackgroundCommand(runtime: BrowserRuntimeContext, threadId: string, taskId: string): Promise<void> {
  await runtime.invokeOnThread(
    'stopBackgroundCommand',
    [threadId, taskId],
    threadId,
    'maker:agent-task:stop',
    (sessionId) => [sessionId, taskId],
    { timeoutMs: RUNNER_INVOKE_RPC_TIMEOUT_MS },
  );
}
