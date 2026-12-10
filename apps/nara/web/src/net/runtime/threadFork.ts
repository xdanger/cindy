import type { BrowserRuntimeContext } from './context';
import { createRuntimeError } from './helpers';
import {
  createForkRequestId,
  recoverForkRequest,
  shouldForgetForkRequest,
  type ForkOutcome,
  type ForkReceipt,
  type ForkRequest,
} from '@cindy/maker-shared/fork-request';
import { makeThreadKey } from '../../threadKey';
import {
  extractSessionClearedAt,
  hasRemoteRowsTrimmed,
  parseMessageTimestamp,
  unwrapMessages,
} from '../../messageOrder';
import type { ForkThreadResult, RawMessage } from '../../types';

async function resolveLatestForkableAssistantClientId(runtime: BrowserRuntimeContext, executorId: string, sessionId: string): Promise<string> {
  const rawSession = await runtime.controller
    .invoke<Record<string, unknown> | null>(executorId, 'local-db:sessions:get', [sessionId])
    .catch(() => null);
  const clearedAt = extractSessionClearedAt(rawSession);
  const activeTurnStartedAt = parseMessageTimestamp(rawSession?.activeTurnStartedAt) ?? 0;
  const lastTurnEndedAt = parseMessageTimestamp(rawSession?.lastTurnEndedAt) ?? 0;
  const inFlight = activeTurnStartedAt > lastTurnEndedAt;
  const completedBefore = inFlight
    ? lastTurnEndedAt > 0
      ? lastTurnEndedAt + 1
      : activeTurnStartedAt
    : null;

  const findAnchor = (list: readonly RawMessage[]): string | null => {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const msg = list[i]!;
      if ((msg as { rewindAt?: unknown }).rewindAt != null) continue;
      const ts = parseMessageTimestamp(msg.createdAt);
      if (clearedAt !== null && ts !== null && ts <= clearedAt) continue;
      if (completedBefore !== null && ts !== null && ts >= completedBefore) continue;
      if (msg.role === 'assistant' && typeof msg.clientId === 'string' && msg.clientId.trim()) {
        return msg.clientId.trim();
      }
    }
    return null;
  };

  const pageSize = 100;
  let beforeId: string | undefined;
  let sawAnyVisibleMessage = false;
  for (let page = 0; page < 3; page += 1) {
    const opts: Record<string, unknown> = beforeId
      ? { limit: pageSize, before: beforeId }
      : completedBefore !== null
        ? { limit: pageSize, beforeTs: completedBefore }
        : { limit: pageSize };
    const raw = await runtime.controller.invoke(executorId, 'local-db:messages:list', [sessionId, opts]);
    const list = unwrapMessages(raw);
    if (list.length === 0) break;
    if (
      !sawAnyVisibleMessage &&
      list.some((m) => {
        if ((m as { rewindAt?: unknown }).rewindAt != null) return false;
        const ts = parseMessageTimestamp(m.createdAt);
        return clearedAt === null || ts === null || ts > clearedAt;
      })
    ) {
      sawAnyVisibleMessage = true;
    }
    const anchor = findAnchor(list);
    if (anchor) return anchor;
    if (list.length < pageSize && !hasRemoteRowsTrimmed(raw)) break;
    const oldest = list[0];
    const nextBefore =
      (typeof oldest?.id === 'string' && oldest.id) ||
      (typeof oldest?.clientId === 'string' && oldest.clientId) ||
      undefined;
    if (!nextBefore || nextBefore === beforeId) break;
    beforeId = nextBefore;
  }

  if (!sawAnyVisibleMessage) {
    throw createRuntimeError('Source session has not run yet', {
      code: 'SOURCE_NEVER_RAN',
    });
  }
  throw createRuntimeError('Wait for the first completed reply', {
    code: 'NO_PRIOR_ASSISTANT',
  });
}

function pendingForkStorageKey(runtime: BrowserRuntimeContext, executorId: string, sessionId: string, anchorKey: string): string {
  const scope = runtime.activeScope ?? runtime.getCurrentScope() ?? 'anon';
  return `nara.fork-request.v1:${JSON.stringify([scope, executorId, sessionId, anchorKey])}`;
}

function readPendingForkRequest(storageKey: string, sessionId: string): ForkRequest | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw || raw.length > 8192) return null;
    const parsed = JSON.parse(raw) as Partial<ForkRequest> | null;
    if (
      !parsed ||
      parsed.version !== 1 ||
      (parsed.action !== 'create' && parsed.action !== 'status') ||
      parsed.sourceSessionId !== sessionId ||
      typeof parsed.requestId !== 'string' ||
      !parsed.requestId.trim() ||
      typeof parsed.messageClientId !== 'string' ||
      !parsed.messageClientId.trim()
    ) {
      return null;
    }
    return {
      version: 1,
      action: parsed.action,
      requestId: parsed.requestId,
      sourceSessionId: parsed.sourceSessionId,
      messageClientId: parsed.messageClientId,
    };
  } catch {
    return null;
  }
}

function writePendingForkRequest(storageKey: string, req: ForkRequest): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(storageKey, JSON.stringify(req));
  } catch {
  }
}

function clearPendingForkRequest(storageKey: string, expectedRequestId: string): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { requestId?: unknown } | null;
    if (parsed?.requestId === expectedRequestId) {
      localStorage.removeItem(storageKey);
    }
  } catch {
  }
}

export async function forkThread(
  runtime: BrowserRuntimeContext,
  threadId: string,
  opts?: { messageClientId?: string; requestId?: string },
): Promise<ForkThreadResult> {
  return runtime.runOrProxy(
    'forkThread',
    [threadId, opts],
    async () => {
      const parsed = runtime.requireThreadKey(threadId);
      const { executorId, sessionId } = parsed;
      const explicitMessageClientId =
        typeof opts?.messageClientId === 'string' && opts.messageClientId.trim()
          ? opts.messageClientId.trim()
          : undefined;
      const anchorKey = explicitMessageClientId ?? '__latest__';
      const storageKey = pendingForkStorageKey(runtime, executorId, sessionId, anchorKey);
      const savedRequest = readPendingForkRequest(storageKey, sessionId);

      let forkRequestVersion = 0;
      try {
        const caps = await runtime.controller.invoke<{ forkRequestVersion?: number }>(
          executorId,
          'maker:fork',
          [{ action: 'capabilities' }],
          { timeoutMs: 10_000 },
        );
        if (caps && typeof caps.forkRequestVersion === 'number') {
          forkRequestVersion = caps.forkRequestVersion;
        }
      } catch {
        forkRequestVersion = 0;
      }

      let createdSession: Record<string, unknown> | null = null;
      let outcome: ForkOutcome | undefined;
      if (forkRequestVersion === 1) {
        let attempt: ForkRequest;
        if (savedRequest) {
          attempt = savedRequest;
        } else {
          const messageClientId =
            explicitMessageClientId ??
            (await resolveLatestForkableAssistantClientId(runtime, executorId, sessionId));
          const requestId =
            typeof opts?.requestId === 'string' && opts.requestId.trim()
              ? opts.requestId.trim()
              : createForkRequestId();
          attempt = {
            version: 1,
            action: 'create',
            requestId,
            sourceSessionId: sessionId,
            messageClientId,
          };
          writePendingForkRequest(storageKey, { ...attempt, action: 'status' });
        }

        let receipt: ForkReceipt<Record<string, unknown>> & { failure?: unknown };
        try {
          receipt = await recoverForkRequest<Record<string, unknown>>(attempt, (req) =>
            runtime.controller.invoke<ForkReceipt<Record<string, unknown>>>(
              executorId,
              'maker:fork',
              [req],
              { timeoutMs: 30_000 },
            ),
          );
        } catch (err) {
          if (shouldForgetForkRequest(attempt.action, err)) {
            clearPendingForkRequest(storageKey, attempt.requestId);
          }
          throw err;
        }

        if (receipt.state === 'complete' && receipt.session) {
          createdSession = receipt.session;
          outcome = receipt.outcome;
          clearPendingForkRequest(storageKey, attempt.requestId);
        } else if (receipt.state === 'failed' || receipt.state === 'not-sent') {
          clearPendingForkRequest(storageKey, attempt.requestId);
          if (attempt.action === 'status') {
            const freshRequest: ForkRequest = {
              version: 1,
              action: 'create',
              requestId: createForkRequestId(),
              sourceSessionId: sessionId,
              messageClientId: attempt.messageClientId,
            };
            writePendingForkRequest(storageKey, { ...freshRequest, action: 'status' });
            let retryReceipt: ForkReceipt<Record<string, unknown>> & { failure?: unknown };
            try {
              retryReceipt = await recoverForkRequest<Record<string, unknown>>(
                freshRequest,
                (req) =>
                  runtime.controller.invoke<ForkReceipt<Record<string, unknown>>>(
                    executorId,
                    'maker:fork',
                    [req],
                    { timeoutMs: 30_000 },
                  ),
              );
            } catch (retryErr) {
              if (shouldForgetForkRequest('create', retryErr)) {
                clearPendingForkRequest(storageKey, freshRequest.requestId);
              }
              throw retryErr;
            }
            if (retryReceipt.state === 'complete' && retryReceipt.session) {
              createdSession = retryReceipt.session;
              outcome = retryReceipt.outcome;
              clearPendingForkRequest(storageKey, freshRequest.requestId);
            } else if (retryReceipt.state === 'failed' || retryReceipt.state === 'not-sent') {
              clearPendingForkRequest(storageKey, freshRequest.requestId);
              throw retryReceipt.failure ?? new Error('Fork failed');
            } else {
              throw createRuntimeError('Fork outcome unknown', {
                code: 'FORK_OUTCOME_UNKNOWN',
                requestId: freshRequest.requestId,
              });
            }
          } else {
            throw receipt.failure ?? new Error('Fork failed');
          }
        } else {
          throw createRuntimeError('Fork outcome unknown', {
            code: 'FORK_OUTCOME_UNKNOWN',
            requestId: attempt.requestId,
          });
        }
      } else {
        if (savedRequest) {
          throw createRuntimeError('Fork outcome unknown', {
            code: 'FORK_OUTCOME_UNKNOWN',
            requestId: savedRequest.requestId,
          });
        }
        const messageClientId =
          explicitMessageClientId ??
          (await resolveLatestForkableAssistantClientId(runtime, executorId, sessionId));
        createdSession = (await runtime.controller.invoke<Record<string, unknown> | null>(
          executorId,
          'maker:fork',
          [sessionId, messageClientId],
          { timeoutMs: 30_000 },
        )) ?? null;
      }

      const newSessionId =
        (typeof createdSession?.id === 'string' && createdSession.id) ||
        (typeof createdSession?.sessionId === 'string' && createdSession.sessionId) ||
        '';
      if (!newSessionId) {
        throw new Error('Fork did not return a session id');
      }
      const newThreadId = makeThreadKey(executorId, newSessionId);
      const title =
        typeof createdSession?.title === 'string' && createdSession.title.trim()
          ? createdSession.title.trim()
          : undefined;
      runtime.emit({ type: 'threads-changed', data: { reason: 'fork', threadId: newThreadId } });
      return {
        threadId: newThreadId,
        executorId,
        sessionId: newSessionId,
        ...(title ? { title } : {}),
        ...(outcome ? { outcome } : {}),
      };
    },
    { timeoutMs: 70_000 },
  );
}
