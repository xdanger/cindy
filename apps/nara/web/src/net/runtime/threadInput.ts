import type { BrowserRuntimeContext } from './context';
import {
  COMPACT_SESSION_INVOKE_TIMEOUT_MS,
  COMPACT_SESSION_RPC_TIMEOUT_MS,
  QUESTION_SUPPLEMENT_RPC_TIMEOUT_MS,
  QUEUE_MOVE_RPC_TIMEOUT_MS,
} from './constants';
import {
  createRuntimeError,
  attachmentInvokeTimeoutMs,
  isTimeoutInvokeError,
  buildQueuedMessagePayload,
} from './helpers';
import { readRuntimeLocale, translateRuntime } from '../../i18n/runtimeBridge';
import { projectionContainsInput, type UnsentInputMutation } from '@cindy/device-link';
import { pendingGhostCardFormDelivery } from '@cindy/maker-shared/ghost-card-form';
import {
  ASYNC_QUESTION_REPLY_CLIENT_ID_PREFIX,
  asyncQuestionNeedsSupplement,
  buildAskUserQuestionDecision,
  formatAsyncQuestionReplyDisplay,
  formatAsyncQuestionSupplement,
} from '@cindy/maker-shared/interaction';
import { isExecutionPausedLocks, isQueueMoveAnchorStaleError } from '@cindy/maker-shared/queue';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { warnQuestionFailure, type QuestionFailureStage } from '../../questionDiagnostics';
import type { NaraSerializedAttachment } from '../../attachments';
import {
  QUEUE_MOVE_UNSUPPORTED_ERROR_CODE,
  normalizeInputProjection,
  readQueueMoveView,
  resolveQueuedInputMove,
  type QueuedInputMoveDirection,
} from '../../inputProjection';
import { isMaintenanceRetryError, toMaintenanceRetryWireMessage } from '../../codedError';
import {
  INPUT_RETAINED_UNSENT_ERROR_CODE,
  MAINTENANCE_RETRY_ERROR_CODE,
  UNSENT_INPUT_GONE_ERROR_CODE,
} from '../../runtimeErrorCodes';
import { randomUuid } from '../browserCrypto';
import { isDeviceMissingChannelError as deviceLacksChannel } from '../channelErrors';
import { commitInputProjection } from '../endpoints';
import type {
  CompactThreadChannel,
  CompactThreadResult,
  QuestionSupplement,
  QueuedInputReceiptResult,
} from '../runtimeContract';
import { makeThreadKey, parseThreadKey } from '../../threadKey';
import { unwrapMessages } from '../../messageOrder';
import type { SlashCommandRange } from '../../slashCommands';
import type { ThreadInputProjection } from '../../types';

function mapMaintenanceRetryError(err: unknown): unknown {
  if (!isMaintenanceRetryError(err)) return err;
  return createRuntimeError(toMaintenanceRetryWireMessage(err), {
    code: MAINTENANCE_RETRY_ERROR_CODE,
    uncertainDelivery: false,
  });
}

export function trackPendingEnqueue(runtime: BrowserRuntimeContext, threadId: string, clientId: string): () => void {
  let set = runtime.pendingEnqueueClientIds.get(threadId);
  if (!set) {
    set = new Set();
    runtime.pendingEnqueueClientIds.set(threadId, set);
  }
  set.add(clientId);
  return () => {
    const cur = runtime.pendingEnqueueClientIds.get(threadId);
    if (!cur) return;
    cur.delete(clientId);
    if (cur.size === 0) runtime.pendingEnqueueClientIds.delete(threadId);
  };
}

async function hydrateQueuedContext(runtime: BrowserRuntimeContext, threadId: string, executorId: string, sessionId: string): Promise<{
  agentKind: unknown;
  workingDir: unknown;
  projectDir: unknown;
  model: unknown;
  effort: unknown;
  permissionMode: unknown;
  fastMode: unknown;
  resumeSessionId: unknown;
  providerId: unknown;
  remoteHostId: unknown;
}> {
  const cached = runtime.aggregator.getCachedThread(threadId);
  const cachedSession = runtime.threadMessagesMemCache.get(threadId)?.session ?? null;
  let session: Record<string, unknown> | null =
    cachedSession && typeof cachedSession === 'object' ? cachedSession : null;
  if (!session) {
    const fetched = await runtime.controller
      .invoke<Record<string, unknown> | null>(executorId, 'local-db:sessions:get', [sessionId])
      .catch(() => null);
    if (fetched && typeof fetched === 'object') {
      session = fetched;
    }
  }
  return {
    agentKind: session?.agentKind ?? cached?.agentKind,
    workingDir: session?.workingDir ?? cached?.workingDir,
    projectDir: session?.projectDir ?? cached?.projectDir,
    model: session?.model ?? cached?.model,
    effort: session?.effort,
    permissionMode: session?.permissionMode,
    fastMode: session?.fastMode,
    resumeSessionId: session?.sdkSessionId,
    providerId: session?.providerId,
    remoteHostId: session?.remoteHostId,
  };
}

async function inspectSteerDelivery(runtime: BrowserRuntimeContext, executorId: string, sessionId: string, clientId: string): Promise<'accepted' | 'in-flight' | 'not-accepted' | 'unknown'> {
  if (!clientId) return 'not-accepted';
  let messagesOk = false;
  let projectionOk = false;
  try {
    const [messages, projection] = await Promise.all([
      runtime.controller
        .invoke(executorId, 'local-db:messages:list', [sessionId, { limit: 15 }])
        .then((res) => {
          messagesOk = true;
          return res;
        })
        .catch(() => null),
      runtime.controller
        .invoke<unknown>(executorId, 'maker:input:get-projection', [
          sessionId,
          { deliveryClientIds: [clientId] },
        ])
        .then((res) => {
          projectionOk = true;
          return res;
        })
        .catch(() => null),
    ]);
    const list = unwrapMessages(messages);
    if (list.some((m) => m.clientId === clientId)) return 'accepted';
    if (
      projectionOk &&
      projection &&
      typeof projection === 'object' &&
      !Array.isArray(projection) &&
      Array.isArray((projection as { pendingQueue?: unknown }).pendingQueue)
    ) {
      const proj = projection as Parameters<typeof projectionContainsInput>[0];
      const settledView: Parameters<typeof projectionContainsInput>[0] = {
        ...proj,
        steeringQueueClientIds: [],
        queueSnapshot: proj.queueSnapshot
          ? { ...proj.queueSnapshot, pendingSteerClientIds: [] }
          : undefined,
        deliveryReceipts: proj.deliveryReceipts?.filter((r) => r.state === 'accepted'),
      };
      if (projectionContainsInput(settledView, clientId)) return 'accepted';
      const stillSteering = Boolean(
        proj.steeringQueueClientIds?.includes(clientId) ||
          proj.queueSnapshot?.pendingSteerClientIds?.includes(clientId),
      );
      if (stillSteering) return 'in-flight';
      if (messagesOk) return 'not-accepted';
    }
  } catch {
  }
  return 'unknown';
}

function publishRetainedInput(
  runtime: BrowserRuntimeContext,
  threadId: string,
  projection: ThreadInputProjection,
  clientId: string,
  scopeGeneration: number,
): boolean {
  if (runtime.scopeGeneration !== scopeGeneration) return true;
  const snap = runtime.liveThreads.applyInputProjection(threadId, projection);
  if (snap) {
    runtime.emit({ type: 'thread-live-state', data: snap });
    return true;
  }
  return !isQueuedInLiveState(runtime, threadId, clientId);
}

function isQueuedInLiveState(runtime: BrowserRuntimeContext, threadId: string, clientId: string): boolean {
  const latest = runtime.liveThreads.getSnapshot(threadId)?.inputProjection;
  return Boolean(
    latest?.pendingQueue.some((entry) => entry.clientId === clientId) ||
      latest?.steeringQueueClientIds?.includes(clientId),
  );
}

export async function wasMessageAccepted(
  runtime: BrowserRuntimeContext,
  executorId: string,
  sessionId: string,
  clientId: string,
  opts?: { steer?: boolean },
): Promise<boolean | 'retained'> {
  if (!clientId) return false;
  if (opts?.steer) {
    return (await inspectSteerDelivery(runtime, executorId, sessionId, clientId)) === 'accepted';
  }
  const startScopeGen = runtime.scopeGeneration;
  try {
    const [messages, projection] = await Promise.all([
      runtime.controller
        .invoke(executorId, 'local-db:messages:list', [sessionId, { limit: 15 }])
        .catch(() => null),
      runtime.controller
        .invoke<unknown>(executorId, 'maker:input:get-projection', [
          sessionId,
          { deliveryClientIds: [clientId] },
        ])
        .catch(() => null),
    ]);
    const list = unwrapMessages(messages);
    if (list.some((m) => m.clientId === clientId)) return true;
    if (
      projection &&
      typeof projection === 'object' &&
      !Array.isArray(projection) &&
      Array.isArray((projection as { pendingQueue?: unknown }).pendingQueue) &&
      projectionContainsInput(projection as Parameters<typeof projectionContainsInput>[0], clientId)
    ) {
      const normalized = normalizeInputProjection(projection);
      const retained =
        Boolean(normalized?.unsentInputs?.some((entry) => entry.item.clientId === clientId)) &&
        !normalized?.pendingQueue.some((entry) => entry.clientId === clientId);
      if (!retained) return true;
      return publishRetainedInput(
        runtime,
        makeThreadKey(executorId, sessionId),
        normalized!,
        clientId,
        startScopeGen,
      )
        ? 'retained'
        : true;
    }
  } catch {
  }
  return false;
}

export async function getThreadInputProjection(runtime: BrowserRuntimeContext, threadId: string): Promise<ThreadInputProjection | null> {
  return runtime.runOrProxy(
    'getThreadInputProjection',
    [threadId],
    async () => {
      const parsed = runtime.requireThreadKey(threadId);
      const existing = runtime.inFlightProjectionFetches.get(threadId);
      if (existing) return existing;
      const promise = runtime.controller
        .invoke<unknown>(parsed.executorId, 'maker:input:get-projection', [parsed.sessionId])
        .then((raw) => commitInputProjection(runtime, threadId, raw))
        .catch(() => null)
        .finally(() => {
          if (runtime.inFlightProjectionFetches.get(threadId) === promise) {
            runtime.inFlightProjectionFetches.delete(threadId);
          }
        });
      runtime.inFlightProjectionFetches.set(threadId, promise);
      return promise;
    },
    { retryOnFailover: true },
  );
}

function pendingFormDelivery(threadId: string): Promise<boolean> | null {
  const parsed = parseThreadKey(threadId);
  if (!parsed) return null;
  return (
    pendingGhostCardFormDelivery(JSON.stringify([parsed.executorId, parsed.sessionId])) ?? null
  );
}

async function assertFormDelivered(
  runtime: BrowserRuntimeContext,
  threadId: string,
  formDelivery: Promise<boolean>,
  stopGen: number,
): Promise<void> {
  const ok = await formDelivery;
  if ((runtime.threadStopGeneration?.get(threadId) ?? 0) !== stopGen) {
    throw createRuntimeError('Message cancelled by Stop', { code: 'CANCELLED_BY_STOP' });
  }
  if (!ok) {
    throw new Error(translateRuntime('ghostCard.formSyncFailed'));
  }
}

export async function sendMessage(
  runtime: BrowserRuntimeContext,
  threadId: string,
  text: string,
  mode: 'send' | 'steer' | 'enqueue' = 'send',
  attachments: readonly NaraSerializedAttachment[] = [],
  opts?: {
        clientId?: string;
        slashCommandRanges?: readonly SlashCommandRange[];
        uiLanguage?: string | null;
        planMode?: boolean;
      },
): Promise<ThreadInputProjection | null> {
  const stopGenBeforeBarrier = runtime.threadStopGeneration?.get(threadId) ?? 0;
  const formDelivery = pendingFormDelivery(threadId);
  if (formDelivery) await assertFormDelivered(runtime, threadId, formDelivery, stopGenBeforeBarrier);
  const sendOpts = {
    ...opts,
    uiLanguage: opts?.uiLanguage !== undefined ? opts.uiLanguage : readRuntimeLocale(),
  };
  return runtime.runOrProxy(
    'sendMessage',
    [threadId, text, mode, attachments, sendOpts],
    async () => {
      const projection = await sendMessageLocal(
        runtime,
        threadId,
        text,
        mode,
        attachments,
        sendOpts,
        stopGenBeforeBarrier,
      );
      if (projection) {
        const snap = runtime.liveThreads.applyInputProjection(threadId, projection);
        if (snap) runtime.emit({ type: 'thread-live-state', data: snap });
      }
      runtime.emit({ type: 'threads-changed', data: { reason: 'send-message', threadId } });
      return projection;
    },
    { timeoutMs: Math.max(60_000, attachmentInvokeTimeoutMs(attachments)) + 45_000 },
  );
}

async function sendMessageLocal(
  runtime: BrowserRuntimeContext,
  threadId: string,
  text: string,
  mode: 'send' | 'steer' | 'enqueue' = 'send',
  attachments: readonly NaraSerializedAttachment[] = [],
  opts?: {
        clientId?: string;
        slashCommandRanges?: readonly SlashCommandRange[];
        uiLanguage?: string | null;
        planMode?: boolean;
        displayText?: string;
        assertCurrent?: () => void;
      },
  initialStopGen?: number,
): Promise<ThreadInputProjection | null> {
  const parsed = runtime.requireThreadKey(threadId);
  const trimmed = text.trim();
  const hasAttachments = attachments.length > 0;
  if (!trimmed && !hasAttachments) throw new Error(translateRuntime('runtime.errEmptyMessage'));

  const stopGen = initialStopGen ?? (runtime.threadStopGeneration.get(threadId) ?? 0);
  const assertNotStopped = () => {
    opts?.assertCurrent?.();
    if ((runtime.threadStopGeneration.get(threadId) ?? 0) !== stopGen) {
      throw createRuntimeError('Message cancelled by Stop', { code: 'CANCELLED_BY_STOP' });
    }
  };
  assertNotStopped();

  const ctx = await hydrateQueuedContext(runtime, threadId, parsed.executorId, parsed.sessionId);
  assertNotStopped();
  const queued = {
    ...buildQueuedMessagePayload({
      text: opts?.displayText ?? trimmed,
      attachments,
      clientId: opts?.clientId,
      slashCommandRanges: opts?.slashCommandRanges,
      uiLanguage: opts?.uiLanguage ?? readRuntimeLocale(),
      planMode: opts?.planMode,
      ...ctx,
    }),
    text: trimmed,
  };
  const invokeOpts = {
    ...(hasAttachments ? { timeoutMs: attachmentInvokeTimeoutMs(attachments) } : {}),
    beforeDispatch: assertNotStopped,
  };

  const steerKey = `${threadId}::${queued.clientId}`;

  if (runtime.pendingTimedOutSteers.has(steerKey)) {
    const state = await inspectSteerDelivery(
      runtime,
      parsed.executorId,
      parsed.sessionId,
      queued.clientId,
    );
    if (state === 'accepted') {
      runtime.pendingTimedOutSteers.delete(steerKey);
      return null;
    }
    if (state !== 'not-accepted') {
      throw createRuntimeError('Previous steer delivery status is still uncertain; please wait and retry',
        { code: 'TIMEOUT' },
      );
    }
    assertNotStopped();
    runtime.pendingTimedOutSteers.delete(steerKey);
  }

  if (mode === 'steer') {
    try {
      const steered = await runtime.controller.invoke<boolean | undefined>(
        parsed.executorId,
        'maker:input:steer',
        [parsed.sessionId, queued, { touchUserSend: true }],
        invokeOpts,
      );
      if (steered === false) {
        assertNotStopped();
        const fallbackProj = await runtime.controller.invoke<unknown>(
          parsed.executorId,
          'maker:input:enqueue',
          [parsed.sessionId, queued, { sendAtMs: Date.now() }],
          invokeOpts,
        );
        return normalizeInputProjection(fallbackProj);
      }
      return null;
    } catch (err) {
      if (isTimeoutInvokeError(err)) {
        const state = await inspectSteerDelivery(
          runtime,
          parsed.executorId,
          parsed.sessionId,
          queued.clientId,
        );
        if (state === 'accepted') {
          return null;
        }
        runtime.pendingTimedOutSteers.add(steerKey);
      }
      throw mapMaintenanceRetryError(err);
    }
  }

  const cancelKey = `${threadId}::${queued.clientId}`;
  const untrackPending = runtime.trackPendingEnqueue(threadId, queued.clientId);
  const enqueueScopeGen = runtime.scopeGeneration;
  try {
    const projection = await runtime.controller.invoke<unknown>(
      parsed.executorId,
      'maker:input:enqueue',
      [parsed.sessionId, queued, { sendAtMs: Date.now() }],
      invokeOpts,
    );
    if (runtime.cancelledEnqueueClientIds.delete(cancelKey)) {
      throw createRuntimeError('Message cancelled by Stop', { code: 'CANCELLED_BY_STOP' });
    }
    const normalized = normalizeInputProjection(projection);
    if (
      normalized?.unsentInputs?.some((entry) => entry.item.clientId === queued.clientId) &&
      !normalized.pendingQueue.some((entry) => entry.clientId === queued.clientId)
    ) {
      if (!publishRetainedInput(runtime, threadId, normalized, queued.clientId, enqueueScopeGen)) {
        return runtime.liveThreads.getSnapshot(threadId)?.inputProjection ?? null;
      }
      let inHistory: boolean;
      try {
        const around = await runtime.controller.invoke(
          parsed.executorId,
          'local-db:messages:around-client-id',
          [parsed.sessionId, queued.clientId, { radius: 0 }],
        );
        inHistory = unwrapMessages(around).some((m) => m.clientId === queued.clientId);
      } catch (lookupErr) {
        const notFound =
          (lookupErr as { code?: unknown } | null)?.code === 'NOT_FOUND' ||
          /\bNOT_FOUND\b/.test(lookupErr instanceof Error ? lookupErr.message : String(lookupErr));
        if (!notFound) {
          throw createRuntimeError(translateRuntime('runtime.errSendUnconfirmed'), {
            code: 'DELIVERY_UNCONFIRMED',
            uncertainDelivery: true,
          });
        }
        inHistory = false;
      }
      if (inHistory || isQueuedInLiveState(runtime, threadId, queued.clientId)) {
        return runtime.liveThreads.getSnapshot(threadId)?.inputProjection ?? null;
      }
      throw createRuntimeError(translateRuntime('thread.unsentLabel'), {
        code: INPUT_RETAINED_UNSENT_ERROR_CODE,
        uncertainDelivery: false,
      });
    }
    return normalized;
  } catch (err) {
    if (err && typeof err === 'object' && (err as { code?: unknown }).code === 'CANCELLED_BY_STOP') {
      runtime.cancelledEnqueueClientIds.delete(cancelKey);
      throw err;
    }
    if (runtime.cancelledEnqueueClientIds.delete(cancelKey)) {
      throw createRuntimeError('Message cancelled by Stop', { code: 'CANCELLED_BY_STOP' });
    }
    if (isTimeoutInvokeError(err)) {
      const delivery = await runtime.wasMessageAccepted(
        parsed.executorId,
        parsed.sessionId,
        queued.clientId,
      );
      if (delivery === 'retained') {
        throw createRuntimeError(translateRuntime('thread.unsentLabel'), {
          code: INPUT_RETAINED_UNSENT_ERROR_CODE,
          uncertainDelivery: false,
        });
      }
      if (delivery) return null;
    }
    throw mapMaintenanceRetryError(err);
  } finally {
    untrackPending();
  }
}

export async function sendQuestionSupplement(
  runtime: BrowserRuntimeContext,
  threadId: string,
  supplement: QuestionSupplement,
): Promise<void> {
  const stopGenBeforeSend = runtime.threadStopGeneration?.get(threadId) ?? 0;
  const scopeGeneration = runtime.scopeGeneration;
  const assertSameAccount = () => {
    if (runtime.scopeGeneration !== scopeGeneration) {
      throw createRuntimeError('Account changed while sending', { code: 'ACCOUNT_SCOPE_CHANGED' });
    }
  };
  const formDelivery = pendingFormDelivery(threadId);
  if (formDelivery) {
    await assertFormDelivered(runtime, threadId, formDelivery, stopGenBeforeSend);
    assertSameAccount();
  }
  return runtime.runOrProxy(
    'sendQuestionSupplement',
    [threadId, supplement],
    async () => {
      const { executorId, sessionId } = runtime.requireThreadKey(threadId);
      const { requestId, persistId, questions, answers } = supplement;
      let stage: QuestionFailureStage = 'resolve';
      const needsSupplement = await asyncQuestionNeedsSupplement(
        () =>
          runtime.controller.invoke<{ accepted: boolean } | void>(
            executorId,
            'maker:resolve-interaction',
            [requestId, buildAskUserQuestionDecision(answers)],
          ),
        async () => {
          assertSameAccount();
          stage = 'history';
          if (!persistId) return undefined;
          const rows = await runtime.controller.invoke(
            executorId,
            'local-db:messages:around-client-id',
            [sessionId, persistId, { radius: 0 }],
          );
          return unwrapMessages(rows).find(
            (row) => row.clientId === persistId && row.role === 'ask_user',
          )?.content;
        },
        requestId,
      ).catch((err: unknown) => {
        warnQuestionFailure('question_supplement', stage, err);
        throw err;
      });
      assertSameAccount();
      if (!needsSupplement) return;
      const live = runtime.liveThreads.getSnapshot(threadId);
      const wasPaused = live?.inputProjection?.queuePaused === true;
      const running = live?.inTurn === true;
      const text = formatAsyncQuestionSupplement(questions, answers, { late: !running });
      if (!text) throw new Error(translateRuntime('runtime.errEmptyMessage'));
      const answerId = bytesToHex(sha256(formatAsyncQuestionSupplement(questions, answers)));
      let projection: ThreadInputProjection | null;
      try {
        projection = await sendMessageLocal(
          runtime,
          threadId,
          text,
          running && !wasPaused ? 'steer' : 'enqueue',
          [],
          {
            clientId: `${ASYNC_QUESTION_REPLY_CLIENT_ID_PREFIX}${requestId}:${answerId}`,
            planMode: false,
            displayText: formatAsyncQuestionReplyDisplay(questions, answers),
            assertCurrent: assertSameAccount,
          },
          stopGenBeforeSend,
        );
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code === INPUT_RETAINED_UNSENT_ERROR_CODE) return;
        warnQuestionFailure('question_supplement', 'send', err);
        throw err;
      }
      if (runtime.scopeGeneration !== scopeGeneration) return;
      const stoppedSince = () =>
        (runtime.threadStopGeneration.get(threadId) ?? 0) !== stopGenBeforeSend;
      if (
        wasPaused &&
        !stoppedSince() &&
        projection?.queuePaused &&
        !isExecutionPausedLocks(projection.queueInteractionLocks)
      ) {
        const resumed = await runtime.controller
          .invoke<unknown>(executorId, 'maker:input:resume', [sessionId, { resumeExecution: false }], {
            beforeDispatch: () => {
              assertSameAccount();
              if (stoppedSince()) {
                throw createRuntimeError('Resume cancelled by Stop', { code: 'CANCELLED_BY_STOP' });
              }
            },
          })
          .catch((err: unknown) => {
            warnQuestionFailure('question_supplement', 'resume', err);
            return null;
          });
        if (runtime.scopeGeneration !== scopeGeneration) return;
        projection = normalizeInputProjection(resumed) ?? projection;
      }
      if (projection) {
        const snap = runtime.liveThreads.applyInputProjection(threadId, projection);
        if (snap) runtime.emit({ type: 'thread-live-state', data: snap });
      }
      runtime.emit({ type: 'threads-changed', data: { reason: 'send-message', threadId } });
    },
    { timeoutMs: QUESTION_SUPPLEMENT_RPC_TIMEOUT_MS },
  );
}

export async function abortThread(runtime: BrowserRuntimeContext, threadId: string): Promise<ThreadInputProjection | null> {
  if (parseThreadKey(threadId)) {
    runtime.threadStopGeneration.set(threadId, (runtime.threadStopGeneration.get(threadId) ?? 0) + 1);
  }
  return runtime.runOrProxy('abortThread', [threadId], async () => {
    const parsed = runtime.requireThreadKey(threadId);
    const inFlightClientIds = [...(runtime.pendingEnqueueClientIds.get(threadId) ?? [])];
    let cancelledProjection: ThreadInputProjection | null = null;
    for (const clientId of inFlightClientIds) {
      const removeRaw = await runtime.controller.invoke<unknown>(
        parsed.executorId,
        'maker:input:remove',
        [parsed.sessionId, clientId, { durableDelivery: true }],
      );
      if (
        removeRaw &&
        typeof removeRaw === 'object' &&
        (removeRaw as { inputDeliveryCancelled?: unknown }).inputDeliveryCancelled === true
      ) {
        runtime.cancelledEnqueueClientIds.add(`${threadId}::${clientId}`);
        cancelledProjection = normalizeInputProjection(removeRaw);
      }
    }
    const raw = await runtime.controller.invoke<unknown>(parsed.executorId, 'maker:input:stop', [
      parsed.sessionId,
      { keepQueue: true, pauseQueue: true, stopRequestId: randomUuid() },
    ]);
    const projection = normalizeInputProjection(raw) ?? cancelledProjection;
    if (projection) {
      const snap = runtime.liveThreads.applyInputProjection(threadId, projection);
      if (snap) runtime.emit({ type: 'thread-live-state', data: snap });
    }
    return projection;
  });
}

export async function compactThread(
  runtime: BrowserRuntimeContext,
  threadId: string,
  channel: CompactThreadChannel,
): Promise<CompactThreadResult> {
  return runtime.runOrProxy(
    'compactThread',
    [threadId, channel],
    async (): Promise<CompactThreadResult> => {
      const parsed = runtime.requireThreadKey(threadId);
      if (channel === 'claude-input') {
        const ctx = await hydrateQueuedContext(runtime, threadId, parsed.executorId, parsed.sessionId);
        const createOpts: Record<string, unknown> = {
          agentKind: 'claude-code',
          planMode: false,
          ...(ctx.workingDir !== undefined ? { workingDir: ctx.workingDir } : {}),
          ...(ctx.projectDir !== undefined ? { projectDir: ctx.projectDir } : {}),
          ...(ctx.model !== undefined ? { model: ctx.model } : {}),
          ...(ctx.effort !== undefined ? { effort: ctx.effort } : {}),
          ...(ctx.permissionMode !== undefined ? { permissionMode: ctx.permissionMode } : {}),
          ...(ctx.fastMode !== undefined ? { fastMode: ctx.fastMode } : {}),
          ...(ctx.resumeSessionId !== undefined ? { resumeSessionId: ctx.resumeSessionId } : {}),
          ...(ctx.providerId !== undefined ? { providerId: ctx.providerId } : {}),
          ...(ctx.remoteHostId !== undefined ? { remoteHostId: ctx.remoteHostId } : {}),
        };
        const marking = runtime.liveThreads.markThreadCompacting(threadId, true);
        if (marking) runtime.emit({ type: 'thread-live-state', data: marking });
        try {
          const raw = await runtime.controller.invoke<unknown>(
            parsed.executorId,
            'maker:input:compact',
            [parsed.sessionId, createOpts, {}],
          );
          const projection = normalizeInputProjection(raw);
          if (projection) {
            const snap = runtime.liveThreads.applyInputProjection(threadId, projection);
            if (snap) runtime.emit({ type: 'thread-live-state', data: snap });
          }
          const rawError =
            projection?.error ??
            (raw && typeof raw === 'object' && typeof (raw as { error?: unknown }).error === 'string'
              ? (raw as { error: string }).error
              : null);
          if (rawError) {
            const cleared = runtime.liveThreads.markThreadCompacting(threadId, false);
            if (cleared) runtime.emit({ type: 'thread-live-state', data: cleared });
          }
          return { kind: 'started', error: rawError, inputProjection: projection };
        } catch (err) {
          const cleared = runtime.liveThreads.markThreadCompacting(threadId, false);
          if (cleared) runtime.emit({ type: 'thread-live-state', data: cleared });
          throw err;
        }
      }
      const marking = runtime.liveThreads.markThreadCompacting(threadId, true);
      if (marking) runtime.emit({ type: 'thread-live-state', data: marking });
      try {
        const raw = await runtime.controller.invoke<unknown>(
          parsed.executorId,
          'maker:compact-session',
          [parsed.sessionId],
          { timeoutMs: COMPACT_SESSION_INVOKE_TIMEOUT_MS },
        );
        const obj = raw && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : null;
        const noop = obj?.noop === true || obj?.compacted === false;
        const tokensBefore =
          typeof obj?.tokensBefore === 'number' && Number.isFinite(obj.tokensBefore)
            ? Math.round(obj.tokensBefore)
            : undefined;
        const estimatedTokensAfter =
          typeof obj?.estimatedTokensAfter === 'number' && Number.isFinite(obj.estimatedTokensAfter)
            ? Math.round(obj.estimatedTokensAfter)
            : undefined;
        return {
          kind: 'completed',
          noop,
          ...(tokensBefore !== undefined ? { tokensBefore } : {}),
          ...(estimatedTokensAfter !== undefined ? { estimatedTokensAfter } : {}),
        };
      } finally {
        const cleared = runtime.liveThreads.markThreadCompacting(threadId, false);
        if (cleared) runtime.emit({ type: 'thread-live-state', data: cleared });
      }
    },
    { timeoutMs: COMPACT_SESSION_RPC_TIMEOUT_MS },
  );
}

interface QueueMoveRefreshCursor {
  seq: number;
  baseVersion: number;
  baseTurnVersion: number;
  baseHost: string | null;
}

const threadQueueMoveRefreshState = new WeakMap<
  BrowserRuntimeContext,
  Map<string, { nextSeq: number; lastAppliedSeq: number; inFlight: number }>
>();

function beginQueueMoveRefresh(
  runtime: BrowserRuntimeContext,
  threadId: string,
  fallbackHost: string | null,
): QueueMoveRefreshCursor {
  let byThread = threadQueueMoveRefreshState.get(runtime);
  if (!byThread) {
    byThread = new Map();
    threadQueueMoveRefreshState.set(runtime, byThread);
  }
  let state = byThread.get(threadId);
  if (!state) {
    state = { nextSeq: 0, lastAppliedSeq: 0, inFlight: 0 };
    byThread.set(threadId, state);
  }
  state.nextSeq += 1;
  state.inFlight += 1;
  return {
    seq: state.nextSeq,
    baseVersion: runtime.liveThreads.getProjectionVersion(threadId),
    baseTurnVersion: runtime.liveThreads.getTurnVersion(threadId),
    baseHost: fallbackHost ?? runtime.liveThreads.getSnapshot(threadId)?.inputProjection?.queueSnapshot?.host ?? null,
  };
}

function endQueueMoveRefresh(runtime: BrowserRuntimeContext, threadId: string): void {
  const byThread = threadQueueMoveRefreshState.get(runtime);
  const state = byThread?.get(threadId);
  if (!state) return;
  state.inFlight -= 1;
  if (state.inFlight <= 0) byThread?.delete(threadId);
}

function shouldDiscardUnsequencedRefresh(
  runtime: BrowserRuntimeContext,
  threadId: string,
  refresh: QueueMoveRefreshCursor,
): boolean {
  if (runtime.liveThreads.getProjectionVersion(threadId) !== refresh.baseVersion) return true;
  const lastApplied = threadQueueMoveRefreshState.get(runtime)?.get(threadId)?.lastAppliedSeq ?? 0;
  return refresh.seq < lastApplied;
}

function markQueueMoveRefreshApplied(
  runtime: BrowserRuntimeContext,
  threadId: string,
  seq: number,
): void {
  const state = threadQueueMoveRefreshState.get(runtime)?.get(threadId);
  if (state && seq > state.lastAppliedSeq) state.lastAppliedSeq = seq;
}

export async function moveQueuedInput(
  runtime: BrowserRuntimeContext,
  threadId: string,
  clientId: string,
  anchorId: string,
  direction: QueuedInputMoveDirection,
): Promise<ThreadInputProjection | null> {
  return runtime.runOrProxy('moveQueuedInput', [threadId, clientId, anchorId, direction], async () => {
    const parsed = runtime.requireThreadKey(threadId);
    const startScopeGen = runtime.scopeGeneration;
    const startDeleteEpoch = runtime.deleteEpoch;
    let threadCleared = false;
    const stopClearWatch = runtime.liveThreads.onThreadCleared(threadId, () => {
      threadCleared = true;
    });
    const isCurrentContext = () =>
      !threadCleared &&
      runtime.scopeGeneration === startScopeGen &&
      (runtime.recentDeletes.get(parsed.executorId) ?? 0) <= startDeleteEpoch;
    const readProjection = () =>
      runtime.controller.invoke<unknown>(
        parsed.executorId,
        'maker:input:get-projection',
        [parsed.sessionId],
      );
    let staleRefresh: QueueMoveRefreshCursor | null = null;
    try {
      const current = await readProjection();
      if (!isCurrentContext()) return null;
      const order = (raw: unknown) =>
        readQueueMoveView(raw)
          .full.map((item) => item.clientId)
          .join('\u0000');
      let raw = current;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const planned = resolveQueuedInputMove(raw, clientId, anchorId, direction);
        if (!planned) break;
        const before = order(raw);
        const args = planned.anchor
          ? [parsed.sessionId, clientId, planned.targetIndex, planned.anchor]
          : [parsed.sessionId, clientId, planned.targetIndex];
        try {
          raw = await runtime.controller.invoke<unknown>(parsed.executorId, 'maker:input:move', args);
        } catch (err: unknown) {
          if (deviceLacksChannel(err)) {
            throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
              code: QUEUE_MOVE_UNSUPPORTED_ERROR_CODE,
            });
          }
          if (planned.anchor && isQueueMoveAnchorStaleError(err)) {
            if (!isCurrentContext()) return null;
            const priorHost = normalizeInputProjection(raw)?.queueSnapshot?.host ?? null;
            staleRefresh = beginQueueMoveRefresh(runtime, threadId, priorHost);
            try {
              raw = await readProjection();
            } catch (refreshErr: unknown) {
              if (!isCurrentContext()) return null;
              throw refreshErr;
            }
            if (!isCurrentContext()) return null;
            break;
          }
          throw err;
        }
        if (!isCurrentContext()) return null;
        if (order(raw) === before) break;
      }
      const normalized = normalizeInputProjection(raw);
      if (!normalized) return null;
      const currentSnapshot = runtime.liveThreads.getSnapshot(threadId)?.inputProjection ?? null;
      const currentHost = currentSnapshot?.queueSnapshot?.host ?? null;
      if (
        staleRefresh !== null &&
        staleRefresh.baseHost !== null &&
        currentHost !== null &&
        currentHost !== staleRefresh.baseHost &&
        normalized.queueSnapshot?.host === staleRefresh.baseHost
      ) {
        return currentSnapshot;
      }
      const unsequencedRefresh = normalized.queueSnapshot ? null : staleRefresh;
      if (unsequencedRefresh && shouldDiscardUnsequencedRefresh(runtime, threadId, unsequencedRefresh)) {
        return currentSnapshot;
      }
      const applyOpts = staleRefresh
        ? {
            bumpVersion: !unsequencedRefresh,
            preserveTurnState: runtime.liveThreads.getTurnVersion(threadId) !== staleRefresh.baseTurnVersion,
          }
        : undefined;
      const snap = runtime.liveThreads.applyInputProjection(threadId, normalized, applyOpts);
      if (snap) {
        if (unsequencedRefresh) markQueueMoveRefreshApplied(runtime, threadId, unsequencedRefresh.seq);
        runtime.emit({ type: 'thread-live-state', data: snap });
        return snap.inputProjection ?? normalized;
      }
      return runtime.liveThreads.getSnapshot(threadId)?.inputProjection ?? normalized;
    } finally {
      stopClearWatch();
      if (staleRefresh) endQueueMoveRefresh(runtime, threadId);
    }
  }, { timeoutMs: QUEUE_MOVE_RPC_TIMEOUT_MS });
}

export async function mutateUnsentInput(runtime: BrowserRuntimeContext, threadId: string, mutation: UnsentInputMutation): Promise<ThreadInputProjection | null> {
  return runtime.runOrProxy('mutateUnsentInput', [threadId, mutation], async () => {
    const parsed = runtime.requireThreadKey(threadId);
    const stopGen = runtime.threadStopGeneration.get(threadId) ?? 0;
    const startScopeGen = runtime.scopeGeneration;
    const assertNotStopped = () => {
      if ((runtime.threadStopGeneration.get(threadId) ?? 0) !== stopGen) {
        throw createRuntimeError('Message cancelled by Stop', {
          code: 'CANCELLED_BY_STOP',
        });
      }
    };
    const raw = await runtime.controller
      .invoke<unknown>(
        parsed.executorId,
        'maker:input:remove',
        [
          parsed.sessionId,
          null,
          {
            unsentInput: {
              action: mutation.action,
              clientId: mutation.clientId,
              generation: mutation.generation,
            },
          },
        ],
        mutation.action === 'retry'
          ? { beforeDispatch: assertNotStopped, preSend: assertNotStopped }
          : undefined,
      )
      .catch((err: unknown) => {
        if (err && typeof err === 'object' && (err as { inFlight?: unknown }).inFlight === true) {
          throw Object.assign(err, { uncertainDelivery: true });
        }
        throw mapMaintenanceRetryError(err);
      });
    if (runtime.scopeGeneration !== startScopeGen) return null;
    const projection = commitInputProjection(runtime, threadId, raw);
    if (
      mutation.action === 'delete' &&
      (raw as { inputDeliveryCancelled?: unknown } | null)?.inputDeliveryCancelled === false
    ) {
      throw createRuntimeError('Unsent input is no longer available', {
        code: UNSENT_INPUT_GONE_ERROR_CODE,
      });
    }
    return projection;
  });
}

export async function getQueuedInputReceipt(
  runtime: BrowserRuntimeContext,
  threadId: string,
  clientId: string,
  opts?: { hadEditLock?: boolean; sinceTimestamp?: number },
): Promise<{
  state: 'removed' | 'accepted' | 'pending' | 'unknown';
  inputProjection: ThreadInputProjection | null;
}> {
  return runtime.runOrProxy(
    'getQueuedInputReceipt',
    [threadId, clientId, opts],
    async (): Promise<QueuedInputReceiptResult> => {
    const parsed = runtime.requireThreadKey(threadId);
    const raw = await runtime.controller.invoke<unknown>(
      parsed.executorId,
      'maker:input:get-projection',
      [parsed.sessionId, { deliveryClientIds: [clientId] }],
    );
    const projection = commitInputProjection(runtime, threadId, raw);
    const receipts =
      raw && typeof raw === 'object' && Array.isArray((raw as { deliveryReceipts?: unknown }).deliveryReceipts)
        ? ((raw as { deliveryReceipts: Array<{ clientId?: unknown; state?: unknown }> }).deliveryReceipts)
        : [];
    const matched = receipts.find((entry) => entry && entry.clientId === clientId);
    const rawState = matched?.state;
    if (rawState === 'removed' || rawState === 'accepted' || rawState === 'pending') {
      return { state: rawState, inputProjection: projection };
    }
    const stillPendingOrSteering = Boolean(
      projection?.pendingQueue.some((entry) => entry.clientId === clientId) ||
        projection?.steeringQueueClientIds?.includes(clientId),
    );
    if (stillPendingOrSteering) {
      return { state: 'pending', inputProjection: projection };
    }
    const LEGACY_HISTORY_LIMIT = 50;
    let messagesOk = false;
    const recentRaw = await runtime.controller
      .invoke<unknown>(parsed.executorId, 'local-db:messages:list', [
        parsed.sessionId,
        { limit: LEGACY_HISTORY_LIMIT },
      ])
      .then((res) => {
        messagesOk = true;
        return res;
      })
      .catch(() => null);
    if (messagesOk) {
      const list = unwrapMessages(recentRaw);
      if (list.some((m) => m.clientId === clientId)) {
        return { state: 'accepted', inputProjection: projection };
      }
      if (projection && opts?.hadEditLock === true) {
        const sinceMs = typeof opts.sinceTimestamp === 'number' ? opts.sinceTimestamp : null;
        let historyCoversSince = list.length < LEGACY_HISTORY_LIMIT;
        if (!historyCoversSince && sinceMs !== null && list.length > 0) {
          const oldestRaw = list[0]?.createdAt;
          const oldestMs =
            typeof oldestRaw === 'number'
              ? oldestRaw
              : typeof oldestRaw === 'string'
                ? Date.parse(oldestRaw)
                : Number.NaN;
          if (Number.isFinite(oldestMs) && oldestMs <= sinceMs) {
            historyCoversSince = true;
          }
        }
        if (historyCoversSince) {
          return { state: 'removed', inputProjection: projection };
        }
      }
    }
    return { state: 'unknown', inputProjection: projection };
  });
}

export async function withdrawQueuedInput(
  runtime: BrowserRuntimeContext,
  threadId: string,
  clientId: string,
  opts?: { hadEditLock?: boolean },
): Promise<{ removed: boolean; inputProjection: ThreadInputProjection | null }> {
  return runtime.runOrProxy('withdrawQueuedInput', [threadId, clientId, opts], async () => {
    const parsed = runtime.requireThreadKey(threadId);
    const raw = await runtime.controller.invoke<unknown>(parsed.executorId, 'maker:input:remove', [
      parsed.sessionId,
      clientId,
      { durableDelivery: true },
    ]);
    const projection = commitInputProjection(runtime, threadId, raw);
    const cancelledFlag =
      raw &&
      typeof raw === 'object' &&
      typeof (raw as { inputDeliveryCancelled?: unknown }).inputDeliveryCancelled === 'boolean'
        ? (raw as { inputDeliveryCancelled: boolean }).inputDeliveryCancelled
        : null;
    if (cancelledFlag !== null) {
      return { removed: cancelledFlag, inputProjection: projection };
    }
    const stillPendingOrSteering = Boolean(
      projection?.pendingQueue.some((entry) => entry.clientId === clientId) ||
        projection?.steeringQueueClientIds?.includes(clientId),
    );
    if (stillPendingOrSteering) {
      return { removed: false, inputProjection: projection };
    }
    const receipt = await runtime.facade.getQueuedInputReceipt(threadId, clientId, opts).catch(() => null);
    const finalProjection = receipt?.inputProjection ?? projection;
    if (receipt?.state === 'removed') {
      return { removed: true, inputProjection: finalProjection };
    }
    if (receipt?.state === 'accepted' || receipt?.state === 'pending') {
      return { removed: false, inputProjection: finalProjection };
    }
    throw createRuntimeError('Queued message withdrawal could not be confirmed', {
      code: 'WITHDRAWAL_UNCONFIRMED',
      uncertainDelivery: true,
    });
  });
}

export async function steerQueuedInput(
  runtime: BrowserRuntimeContext,
  threadId: string,
  item: {
        clientId: string;
        text: string;
        files?: readonly NaraSerializedAttachment[];
        slashCommandRanges?: readonly SlashCommandRange[];
        uiLanguage?: string | null;
      },
): Promise<{ steered: boolean; inputProjection: ThreadInputProjection | null }> {
  const located =
    item.uiLanguage !== undefined ? item : { ...item, uiLanguage: readRuntimeLocale() };
  return runtime.runOrProxy('steerQueuedInput', [threadId, located], async () => {
    const parsed = runtime.requireThreadKey(threadId);
    const stopGen = runtime.threadStopGeneration.get(threadId) ?? 0;
    const assertNotStopped = () => {
      if ((runtime.threadStopGeneration.get(threadId) ?? 0) !== stopGen) {
        throw createRuntimeError('Message cancelled by Stop', { code: 'CANCELLED_BY_STOP' });
      }
    };
    const ctx = await hydrateQueuedContext(runtime, threadId, parsed.executorId, parsed.sessionId);
    assertNotStopped();
    const queued = buildQueuedMessagePayload({
      text: item.text,
      attachments: item.files ?? [],
      slashCommandRanges: item.slashCommandRanges,
      clientId: item.clientId,
      uiLanguage: located.uiLanguage ?? readRuntimeLocale(),
      ...ctx,
    });
    const steered = await runtime.controller
      .invoke<boolean | undefined>(
        parsed.executorId,
        'maker:input:steer',
        [parsed.sessionId, queued, { removeFromQueue: true, touchUserSend: true }],
        { beforeDispatch: assertNotStopped },
      )
      .catch((err: unknown) => {
        throw mapMaintenanceRetryError(err);
      });
    const inputProjection = await runtime.facade.getThreadInputProjection(threadId).catch(() => null);
    return { steered: steered !== false, inputProjection };
  });
}
