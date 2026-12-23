import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { readRemotePush } from '../../net/remoteEvents';
import type { ThreadGoal } from '../../sessionControl';
import { noteThreadGoal } from '../../taskOps/taskActivity';
import { formatErrorMessage } from './types';

export type GoalCommandKind = 'pause' | 'resume' | 'clear';

export interface GoalDraft {
  objective: string;
  maxTurns?: number | null;
}

export interface ThreadGoalControl {
  supported: boolean;
  goal: ThreadGoal | null;
  busy: boolean;
  start: (draft: GoalDraft) => Promise<boolean>;
  update: (draft: GoalDraft) => Promise<boolean>;
  command: (kind: GoalCommandKind) => Promise<boolean>;
}

interface GoalState {
  threadId: string;
  supported: boolean;
  goal: ThreadGoal | null;
}

export function useThreadGoal({
  threadId,
  online,
  visible,
  onError,
}: {
  threadId: string;
  online: boolean;
  visible: boolean;
  onError: (message: string) => void;
}): ThreadGoalControl {
  const [state, setState] = useState<GoalState | null>(null);
  const [busyThreadId, setBusyThreadId] = useState<string | null>(null);
  const pushRevisionRef = useRef(0);
  const readThreadRef = useRef<string | null>(null);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(
    () =>
      api.subscribeEvents((event) => {
        if (event.type !== 'remote-push') return;
        const push = readRemotePush(event.data);
        if (push?.kind !== 'goal-status-changed' || push.threadId !== threadId) return;
        pushRevisionRef.current += 1;
        noteThreadGoal(threadId, push.goal);
        setState({ threadId, supported: true, goal: push.goal });
      }),
    [threadId],
  );

  useEffect(() => {
    if (!online) readThreadRef.current = null;
    if (!online || !visible || readThreadRef.current === threadId) return;
    let disposed = false;
    const read = () => {
      const revision = pushRevisionRef.current;
      void api.getThreadGoal(threadId).then(
        (result) => {
          if (disposed) return;
          readThreadRef.current = threadId;
          if (pushRevisionRef.current !== revision) return;
          noteThreadGoal(threadId, result.goal);
          setState({ threadId, ...result });
        },
        () => undefined,
      );
    };
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', onVisible);
      read();
    };
    if (document.visibilityState === 'hidden') {
      document.addEventListener('visibilitychange', onVisible);
    } else {
      read();
    }
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [online, threadId, visible]);

  const run = useCallback(
    async (task: () => Promise<void>) => {
      setBusyThreadId(threadId);
      try {
        await task();
        return true;
      } catch (err) {
        onErrorRef.current(formatErrorMessage(err));
        return false;
      } finally {
        setBusyThreadId((prev) => (prev === threadId ? null : prev));
      }
    },
    [threadId],
  );

  const own = state?.threadId === threadId ? state : null;
  const goal = own?.goal ?? null;

  const start = useCallback(
    (draft: GoalDraft) => run(() => api.setThreadGoal(threadId, draft.objective, draft.maxTurns)),
    [run, threadId],
  );
  const update = useCallback(
    (draft: GoalDraft) =>
      run(() =>
        api.updateThreadGoal(threadId, {
          ...(draft.objective !== goal?.objective ? { objective: draft.objective } : {}),
          ...(draft.maxTurns !== undefined && draft.maxTurns !== goal?.maxTurns ? { maxTurns: draft.maxTurns } : {}),
        }),
      ),
    [goal?.maxTurns, goal?.objective, run, threadId],
  );
  const command = useCallback(
    (kind: GoalCommandKind) =>
      run(() =>
        kind === 'pause'
          ? api.pauseThreadGoal(threadId)
          : kind === 'resume'
            ? api.resumeThreadGoal(threadId)
            : api.clearThreadGoal(threadId),
      ),
    [run, threadId],
  );

  return {
    supported: own?.supported === true,
    goal,
    busy: busyThreadId === threadId,
    start,
    update,
    command,
  };
}
