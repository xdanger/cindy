import type { RewindCommitOptions } from '../../rewind/rewindModel';
import { readRemotePush } from '../remoteEvents';
import { RUNNER_INVOKE_RPC_TIMEOUT_MS } from './constants';
import type { BrowserRuntimeContext } from './context';

export async function commitRewind(
  runtime: BrowserRuntimeContext,
  threadId: string,
  messageClientId: string,
  opts: RewindCommitOptions,
  rewoundClientIds: readonly string[] = [],
): Promise<void> {
  return runtime.runOrProxy(
    'commitRewind',
    [threadId, messageClientId, opts, rewoundClientIds],
    async () => {
      const { executorId, sessionId } = runtime.requireThreadKey(threadId);
      await runtime.controller.invoke(executorId, 'maker:rewind:commit', [
        sessionId,
        messageClientId,
        opts,
      ]);
      if (!opts.requireLatestUser) return;
      const data = {
        deviceId: executorId,
        channel: 'local-db:messages:deleted',
        payload: {
          sessionId,
          clientId: messageClientId,
          clientIds: [...new Set([messageClientId, ...rewoundClientIds])],
        },
      };
      const push = readRemotePush(data);
      if (push) runtime.applyRemotePushToLocalCache(push, false);
      runtime.emit({ type: 'remote-push', data });
    },
    { timeoutMs: RUNNER_INVOKE_RPC_TIMEOUT_MS },
  );
}
