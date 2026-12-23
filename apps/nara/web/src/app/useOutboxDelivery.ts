import { useEffect, useRef } from 'react';
import { api } from '../api';
import {
  hasCoordinatedPendingModelSwitch,
  subscribeCoordinatedModelSwitch,
} from '../components/thread/modelSwitchCoordinator';
import { groupOutboxRoute } from '../groupOutbox';
import type { MessageKey } from '../i18n';
import {
  conversationGroupId,
  listOutbox,
  turnsPlanOff,
  useOutboxRevision,
  type OutboxEntry,
} from '../outbox';
import { isAuthoritativeSessionNotFoundError } from '../net/channelErrors';
import {
  kickAllOutboxes,
  onTooLateWithdrawal,
  outboxNotReady,
  resumeOutbox,
  setFallbackOutboxRoute,
  type OutboxRoute,
} from '../outboxRunner';
import { readStoredCreations } from '../pendingCreationStore';
import type { PendingThreadCreation } from '../pendingThreadCreation';
import { leadingSlashInvocation, resolveSlashMessageForSend } from '../slashCommands';
import { parseThreadKey } from '../threadKey';
import type { UnifiedThread } from '../types';
import type { createUnarchiveAfterSend } from '../unarchiveAfterSend';
import type {
  usePendingCreationsState,
  usePendingThreadCreations,
} from './usePendingThreadCreations';

export interface OutboxDeliveryParams {
  threadScope: string;
  groupScope: string;
  controllerOnline: boolean;
  onlineRunnerIds: ReadonlySet<string>;
  threadById: ReadonlyMap<string, UnifiedThread>;
  pendingState: Pick<
    ReturnType<typeof usePendingCreationsState>,
    'pendingCreationsById' | 'pendingCreationsRef'
  >;
  createFromOutbox: ReturnType<typeof usePendingThreadCreations>['createFromOutbox'];
  dismissCreation: (threadId: string) => void;
  groups: readonly {
    id: string;
    primaryDeviceId?: string | null;
    hostDeviceIds?: readonly string[];
  }[];
  unarchiveAfterSend: ReturnType<typeof createUnarchiveAfterSend>;
  locale: string;
  showToast: (message: string) => void;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
}

const TOAST_TEXT_LIMIT = 40;

const excerpt = (entry: OutboxEntry): string => {
  const text = entry.text.replace(/\s+/g, ' ').trim() || (entry.attachments[0]?.name ?? '');
  return text.length > TOAST_TEXT_LIMIT ? `${text.slice(0, TOAST_TEXT_LIMIT)}…` : text;
};

async function resolveCommand(
  thread: UnifiedThread | undefined,
  text: string,
  isNewThread: boolean,
) {
  if (!thread || !leadingSlashInvocation(text)) return { text };
  const { commands, piRuntimeStatus } = await api.listSlashCommands({
    executorId: thread.executorId,
    agentKind: thread.agentKind?.trim() || 'claude-code',
    workingDir: thread.workingDir ?? null,
    sessionId: isNewThread ? null : thread.sessionId,
    remoteHostId: thread.remoteHostId ?? null,
    agentDeviceId: thread.agentDeviceId ?? null,
  });
  return resolveSlashMessageForSend(text, commands, {
    agentKind: thread.agentKind,
    isNewThread,
    catalogSettled: piRuntimeStatus !== 'pending',
  });
}

async function withdrawFromHost(threadId: string, clientId: string): Promise<boolean> {
  try {
    return (await api.withdrawQueuedInput(threadId, clientId)).removed;
  } catch (error) {
    if (isAuthoritativeSessionNotFoundError(error)) return true;
    throw error;
  }
}

export function useOutboxDelivery(params: OutboxDeliveryParams): void {
  const { threadScope, groupScope, controllerOnline, onlineRunnerIds, pendingState, groups } =
    params;
  const pendingCreations = pendingState.pendingCreationsById;
  const latestRef = useRef(params);
  latestRef.current = params;

  useEffect(() => {
    const threadRoute = (scope: string, threadId: string): OutboxRoute => {
      const executorId = parseThreadKey(threadId)?.executorId ?? '';
      const creationOf = (): PendingThreadCreation | undefined => {
        const { pendingCreationsRef } = latestRef.current.pendingState;
        return pendingCreationsRef.current[threadId] ?? readStoredCreations(scope)[threadId];
      };
      const canReach = () => {
        const latest = latestRef.current;
        const creation = creationOf();
        const status = creation?.status ?? 'waiting';
        return (
          latest.threadScope === scope &&
          latest.controllerOnline &&
          status === 'waiting' &&
          !latest.threadById.get(threadId)?.taskMove &&
          !hasCoordinatedPendingModelSwitch(scope, threadId) &&
          (latest.onlineRunnerIds.has(executorId) ||
            (!creation && latest.threadById.get(threadId)?.executorOnline === true))
        );
      };
      return {
        ready: canReach,
        asksBeforeRetry: () => {
          const creation = creationOf();
          return Boolean(creation?.payload.worktree && !creation.sessionCreated);
        },
        send: async (entry, stillWanted) => {
          const { threadById, unarchiveAfterSend, createFromOutbox } = latestRef.current;
          const creation = creationOf();
          const thread = threadById.get(threadId);
          const revision = unarchiveAfterSend.revisionOf(threadId);
          const resolved = await resolveCommand(
            thread ?? creation?.optimisticThread,
            entry.text,
            Boolean(creation && !creation.sessionCreated),
          );
          if (!canReach() || !stillWanted()) throw outboxNotReady();
          if (creation) {
            await createFromOutbox(threadId, entry, resolved);
            return;
          }
          await api.sendMessage(
            threadId,
            resolved.text,
            entry.steer ? 'steer' : 'enqueue',
            entry.attachments,
            {
              clientId: entry.clientId,
              ...(resolved.slashCommandRanges
                ? { slashCommandRanges: resolved.slashCommandRanges }
                : {}),
              ...(entry.planMode !== undefined && !entry.steer ? { planMode: entry.planMode } : {}),
            },
          );
          if (turnsPlanOff(scope, threadId, entry)) void api.setThreadPlanMode(threadId, false).catch(() => undefined);
          if (thread) {
            void unarchiveAfterSend.afterSendAccepted(
              thread,
              revision,
              () => latestRef.current.threadScope === scope,
            );
          }
        },
        withdraw: (entry) => withdrawFromHost(threadId, entry.clientId),
      };
    };
    const groupRoute = (scope: string, groupId: string): OutboxRoute =>
      groupOutboxRoute({
        scope,
        groupId,
        deviceFor: (boundId) => {
          const latest = latestRef.current;
          const group = latest.groups.find((candidate) => candidate.id === groupId);
          if (!group || latest.groupScope !== scope || !latest.controllerOnline) return null;
          return (
            [boundId, group.primaryDeviceId, ...(group.hostDeviceIds ?? [])].find(
              (deviceId) =>
                deviceId &&
                (deviceId === group.primaryDeviceId || group.hostDeviceIds?.includes(deviceId)) &&
                latest.onlineRunnerIds.has(deviceId),
            ) ?? null
          );
        },
        locale: () => latestRef.current.locale,
      });
    return setFallbackOutboxRoute((scope, id) => {
      const groupId = conversationGroupId(id);
      return groupId ? groupRoute(scope, groupId) : threadRoute(scope, id);
    });
  }, []);

  useEffect(
    () =>
      onTooLateWithdrawal(({ entry }) => {
        const { showToast, t } = latestRef.current;
        showToast(t('outbox.tooLate', { text: excerpt(entry) }));
      }),
    [],
  );

  useEffect(() => {
    if (!threadScope) return undefined;
    return subscribeCoordinatedModelSwitch(() => kickAllOutboxes(threadScope));
  }, [threadScope]);

  const reachable = controllerOnline ? [...onlineRunnerIds].sort().join(',') : '';
  const outboxRevision = useOutboxRevision();
  useEffect(() => {
    for (const { threadId, status } of Object.values(pendingCreations)) {
      if (
        status === 'waiting' &&
        listOutbox(threadScope, threadId).every((entry) => entry.state === 'withdrawn')
      ) {
        latestRef.current.dismissCreation(threadId);
      }
    }
  }, [threadScope, pendingCreations, outboxRevision]);

  useEffect(() => {
    if (threadScope && reachable) kickAllOutboxes(threadScope);
  }, [threadScope, reachable, outboxRevision]);

  const creating = Object.values(pendingCreations)
    .map(({ threadId, status }) => `${threadId}:${status}`)
    .sort()
    .join(',');
  const groupIds = groups.map((group) => group.id).join(',');
  useEffect(() => {
    if (!threadScope || !reachable) return undefined;
    const resume = () => resumeOutbox(threadScope);
    resume();
    window.addEventListener('online', resume);
    return () => window.removeEventListener('online', resume);
  }, [threadScope, groupScope, reachable, creating, groupIds]);
}
