import { translateRuntime } from '../../i18n/runtimeBridge';
import { normalizeInputProjection } from '../../inputProjection';
import type { ThreadInputProjection } from '../../types';
import { extractErrorCode } from '../channelErrors';
import { QUEUE_MOVE_RPC_TIMEOUT_MS } from './constants';
import type { BrowserRuntimeContext } from './context';

const CLOSE_ATTEMPTS = 2;

export async function clearThreadContext(
  runtime: BrowserRuntimeContext,
  threadId: string,
): Promise<ThreadInputProjection | null> {
  return runtime.runOrProxy(
    'clearThreadContext',
    [threadId],
    async () => {
      const { executorId, sessionId } = runtime.requireThreadKey(threadId);
      const projection = normalizeInputProjection(
        await runtime.controller.invoke(executorId, 'maker:input:clear-session', [sessionId]),
      );
      if (projection) {
        const snapshot = runtime.liveThreads.applyInputProjection(threadId, projection);
        if (snapshot) runtime.emit({ type: 'thread-live-state', data: snapshot });
      }
      for (let attempt = 1; ; attempt += 1) {
        try {
          await runtime.controller.invoke(executorId, 'maker:close-session', [
            sessionId,
            { preserveWorkspace: true },
          ]);
          return projection;
        } catch (error) {
          if (attempt >= CLOSE_ATTEMPTS) {
            const code = extractErrorCode(error) ?? '';
            console.warn('[nara-session] clear incomplete', {
              op: 'clear_session',
              stage: 'close',
              code: /^[A-Z0-9_]{1,48}$/.test(code) ? code : 'UNKNOWN_ERROR',
            });
            throw new Error(translateRuntime('sessionAction.clearIncomplete'));
          }
        }
      }
    },
    { timeoutMs: QUEUE_MOVE_RPC_TIMEOUT_MS },
  );
}

export async function endPlanModeAfterFirstMessage(
  runtime: BrowserRuntimeContext,
  executorId: string,
  sessionId: string,
): Promise<void> {
  await runtime.controller
    .invoke(executorId, 'maker:set-plan-mode', [sessionId, false])
    .catch(() => undefined);
}
