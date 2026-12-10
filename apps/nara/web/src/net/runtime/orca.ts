import type { BrowserRuntimeContext } from './context';
import { RUNNER_INVOKE_RPC_TIMEOUT_MS } from './constants';
import { DEVICE_REMOTE_SETTINGS_CHANNEL } from '@cindy/device-link';
import { normalizeMobileAgentCapabilities } from '@cindy/maker-shared/agent-capabilities';
import {
  hasOrcaWorkerProjectFields,
  orcaWorkerProjectAllowed,
  orcaWorkerProjectUnsupportedError,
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
import type {
  OrcaCreateWorkerOptions,
  OrcaEnableTeamOptions,
  OrcaTeamMutationResult,
  OrcaWorkerProjectSupport,
} from '../../types';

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
