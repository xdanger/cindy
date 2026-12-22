import { CREATE_SESSION_AND_ENQUEUE_CHANNEL, type Topic } from '@cindy/device-link';
import { readRuntimeLocale, translateRuntime } from '../../i18n/runtimeBridge';
import { normalizeInputProjection } from '../../inputProjection';
import { makeThreadKey } from '../../threadKey';
import type { CreateThreadPayload, CreateThreadResult } from '../../types';
import { isWorktreeUnavailableError } from '../../worktreeLaunch';
import { randomUuid } from '../browserCrypto';
import { isDeviceMissingChannelError as deviceLacksChannel } from '../channelErrors';
import { CREATE_AND_ENQUEUE_TIMEOUT_MS } from './constants';
import type { BrowserRuntimeContext } from './context';
import { endPlanModeAfterFirstMessage } from './sessionReset';
import {
  attachmentInvokeTimeoutMs,
  buildQueuedMessagePayload,
  createRuntimeError,
  isTimeoutInvokeError,
  localizeWorkingDirError,
} from './helpers';

interface CreatedThread {
  threadId: string;
  executorId: string;
  sessionId: string;
}

function describeWorktreeCreateError(err: unknown): unknown {
  if (isWorktreeUnavailableError(err)) {
    (err as Error).message = translateRuntime('taskWorktree.errUnavailable');
    return err;
  }
  if (deviceLacksChannel(err)) {
    return createRuntimeError(translateRuntime('taskWorktree.errOutdated'), {
      code: 'WORKTREE_LAUNCH_UNSUPPORTED',
      uncertainDelivery: false,
    });
  }
  return localizeWorkingDirError(err);
}

export async function createWorktreeThread(
  runtime: BrowserRuntimeContext,
  payload: CreateThreadPayload,
  target: {
    executorId: string;
    sessionId: string;
    workingDir: string;
    assertNotStopped: (threadId: string, createdThread?: CreatedThread) => void;
  },
): Promise<CreateThreadResult> {
  const { executorId, sessionId, workingDir, assertNotStopped } = target;
  const worktree = payload.worktree;
  const text = payload.prompt?.trim() ?? '';
  const attachments = payload.attachments ? [...payload.attachments] : [];
  const model = payload.model?.trim() ?? '';
  if (!worktree || !workingDir || !model || payload.agentDeviceId?.trim()) {
    throw new Error(translateRuntime('taskWorktree.errUnavailable'));
  }
  if (!text && attachments.length === 0) {
    throw new Error(translateRuntime('taskWorktree.errNeedsMessage'));
  }
  const created: CreatedThread = {
    threadId: makeThreadKey(executorId, sessionId),
    executorId,
    sessionId,
  };
  const agentKind = payload.agentKind?.trim() || 'claude-code';
  const providerId = payload.providerId?.trim() || undefined;
  const effort = payload.effort?.trim() || undefined;
  const permissionMode = payload.permissionMode?.trim() || undefined;
  const firstMessage = buildQueuedMessagePayload({
    text,
    attachments,
    agentKind,
    workingDir,
    model,
    effort,
    permissionMode,
    fastMode: payload.fastMode,
    providerId,
    slashCommandRanges: payload.slashCommandRanges,
    clientId: payload.clientId,
    uiLanguage: payload.uiLanguage ?? readRuntimeLocale(),
    ...(payload.planMode ? { planMode: true } : {}),
  });
  const request = {
    id: sessionId,
    agentKind,
    model,
    workingDir,
    workspaceKind: 'project',
    ...(providerId ? { providerId } : {}),
    ...(effort ? { effort } : {}),
    ...(payload.fastMode !== undefined ? { fastMode: payload.fastMode } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(payload.planMode ? { planMode: true } : {}),
    worktree: {
      workingDir,
      baseRepo: worktree.baseRepo,
      sourceBranch: worktree.sourceBranch,
    },
    firstMessage,
    enqueueOpts: { sendAtMs: Date.now() },
  };
  const scopeGen = runtime.scopeGeneration;
  let result: Record<string, unknown> | null = null;
  try {
    result = await runtime.controller.invoke<Record<string, unknown>>(
      executorId,
      CREATE_SESSION_AND_ENQUEUE_CHANNEL,
      [request],
      {
        timeoutMs: Math.max(CREATE_AND_ENQUEUE_TIMEOUT_MS, attachmentInvokeTimeoutMs(attachments)),
        beforeDispatch: () => assertNotStopped(created.threadId),
      },
    );
  } catch (err) {
    const accepted =
      isTimeoutInvokeError(err) &&
      (await runtime.wasMessageAccepted(executorId, sessionId, firstMessage.clientId));
    if (!accepted) throw describeWorktreeCreateError(err);
  }
  if (result?.status === 'archived' || result?.status === 'deleted') {
    throw createRuntimeError(translateRuntime('taskWorktree.errGone'), {
      code: 'WORKTREE_THREAD_GONE',
      uncertainDelivery: false,
    });
  }
  await runtime.controller
    .subscribe(executorId, ['sessions', `session:${sessionId}` as Topic])
    .then(() => {
      runtime.confirmedThreadSubscriptions.add(created.threadId);
      if (!runtime.tabHub.isThreadSubscribed(created.threadId)) {
        runtime.creationOnlySubscriptions.add(created.threadId);
      }
    })
    .catch(() => undefined);
  try {
    assertNotStopped(created.threadId, created);
  } catch (stopped) {
    await stopStartedInput(runtime, created, firstMessage.clientId);
    throw stopped;
  }
  if (payload.planMode) await endPlanModeAfterFirstMessage(runtime, executorId, sessionId);
  if (runtime.scopeGeneration === scopeGen) {
    const projection = normalizeInputProjection(result?.projection);
    if (projection?.unsentInputs?.some((entry) => entry.item.clientId === firstMessage.clientId)) {
      const snap = runtime.liveThreads.applyInputProjection(created.threadId, projection);
      if (snap) runtime.emit({ type: 'thread-live-state', data: snap });
    }
  }
  return {
    ...created,
    workspace: result?.worktreeFallbackToBaseDir === true ? 'folder' : 'worktree',
  };
}

async function stopStartedInput(
  runtime: BrowserRuntimeContext,
  created: CreatedThread,
  clientId: string,
): Promise<void> {
  const { executorId, sessionId } = created;
  await runtime.controller
    .invoke(executorId, 'maker:input:remove', [sessionId, clientId, { durableDelivery: true }])
    .catch(() => undefined);
  await runtime.controller
    .invoke(executorId, 'maker:input:stop', [
      sessionId,
      { keepQueue: true, pauseQueue: true, stopRequestId: randomUuid() },
    ])
    .catch(() => undefined);
}
