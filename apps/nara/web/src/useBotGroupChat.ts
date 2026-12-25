import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BOT_GROUP_REMOTE_COLLECTION_ID,
  type BotGroupMessageView,
  type BotGroupMention,
  type BotGroupRemoteChatData,
} from '@cindy/maker-shared/botGroupChat';
import { latestBotGroupMainReadMessage } from '@cindy/maker-shared/botGroupPresentation';
import type { BotGroupTrackedMention } from '@cindy/maker-shared/botGroupMentions';
import type { NaraSerializedAttachment } from './attachments';
import { api } from './api';
import {
  EMPTY_GROUP_OUTBOX,
  groupOutboxRoute,
  groupSendMessage,
  pendingGroupSend,
  reconcileGroupSends,
  type PendingBotGroupSend,
} from './groupOutbox';
import {
  groupConversationId,
  putOutboxEntry,
  requeueOutboxEntry,
  stageLocalAttachment,
  useOutbox,
  withLocalPreviews,
  type OutboxEntry,
} from './outbox';
import { kickOutbox, registerOutboxRoute, useOutboxSending } from './outboxRunner';
import { useI18n } from './i18n';
import { randomUuid } from './net/browserCrypto';
import {
  getRemoteBotGroupOnDevice,
  invokeRemoteBotGroupAction,
  isBotGroupUnsupportedError,
  peekCachedBotGroupDetail,
  resolveBotGroupErrorKey,
  type BotGroupExecutionTier,
  type BotGroupLocalReadState,
  type BotGroupUserErrorKey,
  type UnifiedBotGroup,
} from './net/botGroups';
import type { RunnerDevice } from './types';
import { useDocumentVisible } from './useDocumentVisible';

const DETAIL_REFRESH_COALESCE_MS = 150;
const EMPTY_FAILED_HOSTS: ReadonlySet<string> = new Set();

const latestSelfMessage = (messages: readonly BotGroupMessageView[]) =>
  [...messages].reverse().find((msg) => msg.authorKind === 'user' && msg.isSelf !== false);

const lastSequence = (messages: readonly BotGroupMessageView[]) =>
  messages.reduce((last, msg) => Math.max(last, msg.sequence), 0);

export interface FailedBotGroupSend {
  entry: OutboxEntry;
  placedAfter: number;
  message: BotGroupMessageView;
}

export interface OutgoingGroupAttachment {
  file: File | null;
  uploaded: NaraSerializedAttachment | null;
  upload?: Promise<NaraSerializedAttachment>;
}

export interface SendBotGroupMessageParams {
  text: string;
  mentions: BotGroupMention;
  trackedMentions?: BotGroupTrackedMention[];
  quote?: BotGroupMessageView | null;
  attachments?: readonly OutgoingGroupAttachment[];
}

export interface UseBotGroupChatResult {
  group: BotGroupRemoteChatData | null;
  verified: boolean;
  hostReadAt: number | undefined;
  activeDeviceId: string | null;
  hostOnline: boolean;
  loading: boolean;
  errorKey: BotGroupUserErrorKey | null;
  actionErrorKey: BotGroupUserErrorKey | null;
  busyAction: string | null;
  pendingSends: readonly PendingBotGroupSend[];
  failedSends: readonly FailedBotGroupSend[];
  messageKeys: ReadonlyMap<string, string>;
  clearActionError: () => void;
  reload: () => Promise<void>;
  outboxScope: string;
  sendMessage: (params: SendBotGroupMessageParams) => boolean;
  resendEntry: (entry: OutboxEntry) => void;
  stopRound: () => Promise<boolean>;
  continueRound: () => Promise<boolean>;
  markRead: (detail?: BotGroupRemoteChatData | null) => Promise<void>;
  startPlan: (planId: string) => Promise<boolean>;
  dismissPlan: (planId: string) => Promise<boolean>;
  continuePlan: (planId: string) => Promise<boolean>;
  retryPlan: (planId: string) => Promise<boolean>;
  setPlanAutoContinue: (planId: string, autoContinue: boolean) => Promise<boolean>;
  skipPlanStep: (planId: string, position: number, executionId?: string) => Promise<boolean>;
}

function isRunnerConnectable(runner: RunnerDevice | undefined): boolean {
  return Boolean(runner && runner.online && runner.remoteControlEnabled);
}

export function useBotGroupChat({
  authenticated,
  accountScope,
  groupId,
  preferredDeviceId,
  unifiedGroup,
  runners,
  onDetailLoaded,
  onReadRecorded,
}: {
  authenticated: boolean;
  accountScope: string | null;
  groupId: string | null;
  preferredDeviceId?: string | null;
  unifiedGroup: UnifiedBotGroup | null;
  runners: readonly RunnerDevice[];
  onDetailLoaded?: (
    deviceId: string,
    detail: BotGroupRemoteChatData,
    executionTier?: BotGroupExecutionTier,
  ) => void;
  onReadRecorded?: (groupId: string, patch: BotGroupLocalReadState) => void;
}): UseBotGroupChatResult {
  const { locale } = useI18n();
  const documentVisible = useDocumentVisible();
  const targetKey =
    authenticated && accountScope && groupId ? `${accountScope}\0${groupId}` : '';
  const [group, setGroup] = useState<BotGroupRemoteChatData | null>(() =>
    authenticated && accountScope && groupId ? peekCachedBotGroupDetail(accountScope, groupId) : null,
  );
  const [stateTargetKey, setStateTargetKey] = useState(targetKey);
  const [loaded, setLoaded] = useState<{ group: BotGroupRemoteChatData; readAt?: number } | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [errorKey, setErrorKey] = useState<BotGroupUserErrorKey | null>(null);
  const [actionErrorKey, setActionErrorKey] = useState<BotGroupUserErrorKey | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [outbox, setOutbox] = useState(EMPTY_GROUP_OUTBOX);
  const [failedHosts, setFailedHosts] = useState<ReadonlySet<string>>(EMPTY_FAILED_HOSTS);
  const sameTarget = stateTargetKey === targetKey;
  const ownGroup = sameTarget && group?.id === groupId ? group : null;
  const verified = ownGroup !== null && loaded?.group === ownGroup;
  const ownOutbox = sameTarget ? outbox : EMPTY_GROUP_OUTBOX;
  const { pendingSends: sentSends, messageKeys } = ownOutbox;
  const activeFailedHosts = sameTarget ? failedHosts : EMPTY_FAILED_HOSTS;
  const outboxScope = accountScope ?? '';
  const conversation = groupId ? groupConversationId(groupId) : '';
  const entries = useOutbox(outboxScope, conversation);
  const sendingKey = useOutboxSending(entries);

  const localeRef = useRef(locale);
  localeRef.current = locale;
  const onDetailLoadedRef = useRef(onDetailLoaded);
  onDetailLoadedRef.current = onDetailLoaded;
  const onReadRecordedRef = useRef(onReadRecorded);
  onReadRecordedRef.current = onReadRecorded;
  const groupEpochRef = useRef(0);
  const loadSeqRef = useRef(0);
  const activeDeviceIdRef = useRef<string | null>(null);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryAttemptRef = useRef(0);
  const wasDocumentVisibleRef = useRef(documentVisible);
  const lastReadMarkerRef = useRef<string>('');

  const runnerById = useMemo(
    () => new Map(runners.map((runner) => [runner.deviceId, runner])),
    [runners],
  );

  const orderedCandidateDeviceIds = useMemo(() => {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const push = (id: string | null | undefined) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      ordered.push(id);
    };
    if (preferredDeviceId && isRunnerConnectable(runnerById.get(preferredDeviceId))) {
      push(preferredDeviceId);
    }
    if (unifiedGroup) {
      for (const id of unifiedGroup.hostDeviceIds) push(id);
      push(unifiedGroup.primaryDeviceId);
    }
    if (preferredDeviceId) push(preferredDeviceId);
    if (ordered.length === 0) {
      for (const runner of runners) {
        if (isRunnerConnectable(runner)) push(runner.deviceId);
      }
    }
    return ordered;
  }, [preferredDeviceId, unifiedGroup, runners, runnerById]);

  const activeDeviceId = useMemo(() => {
    for (const id of orderedCandidateDeviceIds) {
      if (!activeFailedHosts.has(id) && isRunnerConnectable(runnerById.get(id))) {
        return id;
      }
    }
    for (const id of orderedCandidateDeviceIds) {
      if (isRunnerConnectable(runnerById.get(id))) return id;
    }
    return orderedCandidateDeviceIds[0] ?? null;
  }, [orderedCandidateDeviceIds, activeFailedHosts, runnerById]);

  activeDeviceIdRef.current = activeDeviceId;

  const hostOnline = Boolean(activeDeviceId && isRunnerConnectable(runnerById.get(activeDeviceId)));

  useEffect(() => {
    groupEpochRef.current += 1;
    loadSeqRef.current += 1;
    retryAttemptRef.current = 0;
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    lastReadMarkerRef.current = '';
    setFailedHosts(EMPTY_FAILED_HOSTS);
    setLoaded(null);
    setStateTargetKey(targetKey);
    setOutbox(EMPTY_GROUP_OUTBOX);
    setActionErrorKey(null);
    setErrorKey(null);
    setBusyAction(null);
    if (!authenticated || !accountScope || !groupId) {
      setGroup(null);
      return;
    }
    setGroup(peekCachedBotGroupDetail(accountScope, groupId));
  }, [authenticated, accountScope, groupId, targetKey]);

  const loadFromHost = useCallback(
    async (targetDeviceId: string | null, allowFailover: boolean) => {
      if (!authenticated || !groupId || !targetDeviceId) return;
      if (!isRunnerConnectable(runnerById.get(targetDeviceId))) return;
      const startEpoch = groupEpochRef.current;
      const startSeq = (loadSeqRef.current += 1);
      setLoading(true);
      try {
        const res = await getRemoteBotGroupOnDevice(targetDeviceId, groupId, localeRef.current);
        if (
          groupEpochRef.current !== startEpoch ||
          loadSeqRef.current !== startSeq ||
          activeDeviceIdRef.current !== targetDeviceId
        ) {
          return;
        }
        if (!res) {
          throw new Error('NOT_FOUND');
        }
        setGroup(res.data);
        setLoaded({ group: res.data, readAt: res.lastReadAt });
        setErrorKey(null);
        retryAttemptRef.current = 0;
        if (retryTimerRef.current !== null) {
          clearTimeout(retryTimerRef.current);
          retryTimerRef.current = null;
        }
        setOutbox((prev) => reconcileGroupSends(prev, res.data.messages));
        onDetailLoadedRef.current?.(targetDeviceId, res.data, res.executionTier);
      } catch (err) {
        if (
          groupEpochRef.current !== startEpoch ||
          loadSeqRef.current !== startSeq ||
          activeDeviceIdRef.current !== targetDeviceId
        ) {
          return;
        }
        if (allowFailover) {
          const fallbackId = orderedCandidateDeviceIds.find(
            (id) =>
              id !== targetDeviceId &&
              !activeFailedHosts.has(id) &&
              isRunnerConnectable(runnerById.get(id)),
          );
          if (fallbackId) {
            setFailedHosts((prev) => new Set([...prev, targetDeviceId]));
            return;
          }
        }
        setErrorKey(resolveBotGroupErrorKey(err, 'load'));
      } finally {
        if (groupEpochRef.current === startEpoch && loadSeqRef.current === startSeq) {
          setLoading(false);
        }
      }
    },
    [authenticated, groupId, runnerById, orderedCandidateDeviceIds, activeFailedHosts],
  );

  const reload = useCallback(async () => {
    await loadFromHost(activeDeviceId, true);
  }, [loadFromHost, activeDeviceId]);

  useEffect(() => {
    if (!authenticated || !groupId || !activeDeviceId || !hostOnline) return;
    void loadFromHost(activeDeviceId, true);
  }, [authenticated, accountScope, groupId, activeDeviceId, hostOnline, loadFromHost]);

  useEffect(() => {
    const wasVisible = wasDocumentVisibleRef.current;
    wasDocumentVisibleRef.current = documentVisible;
    if (!authenticated || !documentVisible || !groupId || !activeDeviceId || !hostOnline) {
      return undefined;
    }
    const release = api.retainBotGroupView(activeDeviceId, groupId);
    if (!wasVisible) {
      retryAttemptRef.current = 0;
      void loadFromHost(activeDeviceId, true);
    }
    return release;
  }, [authenticated, documentVisible, groupId, activeDeviceId, hostOnline, loadFromHost]);

  useEffect(() => {
    if (
      verified ||
      loading ||
      !errorKey ||
      !authenticated ||
      !documentVisible ||
      !groupId ||
      !activeDeviceId ||
      !hostOnline
    ) {
      if (retryTimerRef.current !== null) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      return undefined;
    }
    const attempt = retryAttemptRef.current;
    const delayMs = Math.min(30_000, 3_000 * 2 ** Math.min(attempt, 4));
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      retryAttemptRef.current = attempt + 1;
      void loadFromHost(activeDeviceId, true);
    }, delayMs);
    return () => {
      if (retryTimerRef.current !== null) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [verified, loading, errorKey, authenticated, documentVisible, groupId, activeDeviceId, hostOnline, loadFromHost]);

  useEffect(() => {
    if (!authenticated || !groupId) return undefined;
    const scheduleReload = () => {
      if (refreshTimerRef.current !== null) return;
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        void reload();
      }, DETAIL_REFRESH_COALESCE_MS);
    };
    const unsub = api.subscribeEvents((event) => {
      if (event.type === 'remote-resources-changed') {
        const data = event.data as {
          collectionId?: string;
          resourceRefs?: Array<{ id?: string; collectionId?: string }>;
        };
        if (data?.collectionId !== BOT_GROUP_REMOTE_COLLECTION_ID) return;
        const refs = data.resourceRefs;
        if (refs && refs.length > 0 && !refs.some((ref) => ref.id === groupId)) return;
        scheduleReload();
      } else if (event.type === 'presence') {
        const data = event.data as { deviceId?: string; becameConnectable?: boolean };
        if (data?.deviceId && data.becameConnectable) {
          setFailedHosts((prev) => {
            if (!prev.has(data.deviceId!)) return prev;
            const next = new Set(prev);
            next.delete(data.deviceId!);
            return next;
          });
          if (orderedCandidateDeviceIds.includes(data.deviceId)) {
            scheduleReload();
          }
        }
      }
    });
    return () => {
      unsub();
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [authenticated, groupId, orderedCandidateDeviceIds, reload]);

  const invokeAction = useCallback(
    async (actionId: string, input?: Record<string, unknown>, trackBusy = true): Promise<boolean> => {
      if (!authenticated || !groupId || !activeDeviceId || !hostOnline) return false;
      const startEpoch = groupEpochRef.current;
      const targetDeviceId = activeDeviceId;
      if (trackBusy) setBusyAction(actionId);
      setActionErrorKey(null);
      try {
        await invokeRemoteBotGroupAction(targetDeviceId, groupId, actionId, localeRef.current, input);
        if (groupEpochRef.current !== startEpoch) return true;
        if (actionId !== 'read' && activeDeviceIdRef.current === targetDeviceId) {
          await loadFromHost(targetDeviceId, false);
        }
        return true;
      } catch (err) {
        if (groupEpochRef.current !== startEpoch) return false;
        if (isBotGroupUnsupportedError(err)) {
          setFailedHosts((prev) => new Set([...prev, targetDeviceId]));
        }
        setActionErrorKey(resolveBotGroupErrorKey(err, 'action'));
        return false;
      } finally {
        if (trackBusy && groupEpochRef.current === startEpoch) {
          setBusyAction((cur) => (cur === actionId ? null : cur));
        }
      }
    },
    [authenticated, groupId, activeDeviceId, hostOnline, loadFromHost],
  );

  const canHost = (deviceId: string) =>
    Boolean(unifiedGroup?.hostDeviceIds.includes(deviceId)) &&
    isRunnerConnectable(runnerById.get(deviceId));
  const routeRef = useRef({ loadFromHost, canHost, messages: ownGroup?.messages ?? [] });
  routeRef.current = { loadFromHost, canHost, messages: ownGroup?.messages ?? [] };
  const sendDeviceId = authenticated && hostOnline ? activeDeviceId : null;
  useEffect(() => {
    if (!outboxScope || !groupId || !sendDeviceId) return undefined;
    const startEpoch = groupEpochRef.current;
    const isCurrent = () => groupEpochRef.current === startEpoch;
    const base = groupOutboxRoute({
      scope: outboxScope,
      groupId,
      deviceFor: (boundId) =>
        boundId && routeRef.current.canHost(boundId) ? boundId : sendDeviceId,
      locale: () => localeRef.current,
    });
    return registerOutboxRoute(outboxScope, conversation, {
      ...base,
      send: async (entry, stillWanted) => {
        const { messages } = routeRef.current;
        const pending = pendingGroupSend(
          outboxScope,
          entry,
          latestSelfMessage(messages),
          lastSequence(messages),
        );
        const settle = (acked: boolean) => {
          if (!isCurrent()) return;
          setOutbox((prev) => ({
            ...prev,
            pendingSends: prev.pendingSends.flatMap((item) =>
              item.clientId !== entry.clientId ? [item] : acked ? [{ ...item, acked }] : [],
            ),
          }));
        };
        setOutbox((prev) => {
          const next = {
            ...prev,
            pendingSends: [
              ...prev.pendingSends.filter((item) => item.clientId !== entry.clientId),
              pending,
            ],
          };
          return entry.uncertain ? reconcileGroupSends(next, messages) : next;
        });
        setActionErrorKey(null);
        try {
          await base.send(entry, stillWanted);
        } catch (error) {
          settle(false);
          throw error;
        }
        settle(true);
        if (isCurrent()) void routeRef.current.loadFromHost(sendDeviceId, false);
      },
    });
  }, [outboxScope, conversation, groupId, sendDeviceId]);

  const sendMessage = useCallback(
    (params: SendBotGroupMessageParams): boolean => {
      const text = params.text.trim();
      const attachments = (params.attachments ?? []).map(({ file, uploaded, upload }) =>
        uploaded ?? stageLocalAttachment(outboxScope, file!, upload),
      );
      if (!authenticated || !groupId || (!text && attachments.length === 0)) return false;
      const placedAfter = lastSequence(ownGroup?.messages ?? []);
      const saved = putOutboxEntry(outboxScope, conversation, {
        clientId: randomUuid(),
        state: 'waiting',
        createdAt: Date.now(),
        text,
        attachments,
        deviceId: activeDeviceId ?? '',
        reason: '',
        group: {
          mentions: params.mentions,
          trackedMentions: params.trackedMentions ?? [],
          quote: params.quote ?? null,
          afterSequence: placedAfter,
          placedAfter,
        },
      });
      if (saved) kickOutbox(outboxScope, conversation);
      return saved;
    },
    [authenticated, groupId, ownGroup, activeDeviceId, outboxScope, conversation],
  );

  const pendingSends = useMemo<readonly PendingBotGroupSend[]>(() => {
    const messages = ownGroup?.messages ?? [];
    const self = latestSelfMessage(messages);
    const sending = new Set(sendingKey.split('\u0000'));
    const echoed = new Set(messageKeys.values());
    const sent = new Map(sentSends.map((send) => [send.clientId, send]));
    const waiting = entries.filter(
      (entry) =>
        entry.state === 'waiting' && entry.group && !echoed.has(`pending:${entry.clientId}`),
    );
    const waitingIds = new Set(waiting.map((entry) => entry.clientId));
    return [
      ...sentSends.filter((send) => !waitingIds.has(send.clientId)),
      ...waiting.map((entry) => ({
        ...(sent.get(entry.clientId) ??
          pendingGroupSend(outboxScope, entry, self, lastSequence(messages))),
        entry,
        inFlight: sending.has(entry.clientId),
      })),
    ];
  }, [entries, ownGroup, messageKeys, outboxScope, sendingKey, sentSends]);

  const failedSends = useMemo<FailedBotGroupSend[]>(() => {
    const self = latestSelfMessage(ownGroup?.messages ?? []);
    return entries.flatMap((entry) => {
      if (entry.state !== 'failed' || !entry.group) return [];
      const { mentions, quote, placedAfter } = entry.group;
      return [
        {
          entry,
          placedAfter,
          message: groupSendMessage({
            ...entry,
            attachments: withLocalPreviews(outboxScope, entry.attachments),
            mentions,
            quote,
            placedAfter,
            self,
          }),
        },
      ];
    });
  }, [entries, ownGroup, outboxScope]);

  const resendEntry = useCallback(
    (entry: OutboxEntry) => {
      requeueOutboxEntry(outboxScope, conversation, entry.clientId);
      kickOutbox(outboxScope, conversation);
    },
    [outboxScope, conversation],
  );

  const markRead = useCallback(
    async (detailOverride?: BotGroupRemoteChatData | null) => {
      const target = detailOverride ?? ownGroup;
      if (!authenticated || !groupId || !activeDeviceId || !hostOnline || !target) return;
      const startEpoch = groupEpochRef.current;
      if (target.supportsReadReceipts) {
        const latest = latestBotGroupMainReadMessage(target.messages);
        if (!latest) return;
        const marker = `msg:${latest.id}`;
        if (lastReadMarkerRef.current === marker) return;
        lastReadMarkerRef.current = marker;
        onReadRecordedRef.current?.(groupId, {
          lastReadAt: Math.max(latest.createdAt, target.lastReplyAt ?? 0, Date.now()),
          ...(latest.serverSequence ? { lastReadSeq: latest.serverSequence } : {}),
        });
        try {
          await invokeRemoteBotGroupAction(activeDeviceId, groupId, 'read', localeRef.current, {
            messageId: latest.id,
            ...(target.latestFailureAt ? { failureReadAt: target.latestFailureAt } : {}),
          });
        } catch {
          if (groupEpochRef.current === startEpoch && lastReadMarkerRef.current === marker) {
            lastReadMarkerRef.current = '';
          }
        }
        return;
      }
      if (target.supportsLocalReadSync) {
        const maxAt = target.messages.reduce(
          (max, msg) => Math.max(max, msg.createdAt),
          target.lastReplyAt ?? 0,
        );
        if (maxAt <= 0) return;
        const marker = `at:${maxAt}`;
        if (lastReadMarkerRef.current === marker) return;
        lastReadMarkerRef.current = marker;
        onReadRecordedRef.current?.(groupId, { lastReadAt: maxAt });
        try {
          await invokeRemoteBotGroupAction(activeDeviceId, groupId, 'read', localeRef.current, {
            at: maxAt,
          });
        } catch {
          if (groupEpochRef.current === startEpoch && lastReadMarkerRef.current === marker) {
            lastReadMarkerRef.current = '';
          }
        }
      }
    },
    [authenticated, groupId, activeDeviceId, hostOnline, ownGroup],
  );

  const stopRound = useCallback(() => invokeAction('stop'), [invokeAction]);
  const continueRound = useCallback(() => invokeAction('continue'), [invokeAction]);
  const startPlan = useCallback(
    (planId: string) => invokeAction('plan-start', { planId }),
    [invokeAction],
  );
  const dismissPlan = useCallback(
    (planId: string) => invokeAction('plan-dismiss', { planId }),
    [invokeAction],
  );
  const continuePlan = useCallback(
    (planId: string) => invokeAction('plan-continue', { planId }),
    [invokeAction],
  );
  const retryPlan = useCallback(
    (planId: string) => invokeAction('plan-retry', { planId }),
    [invokeAction],
  );
  const setPlanAutoContinue = useCallback(
    (planId: string, autoContinue: boolean) =>
      invokeAction('plan-auto-continue', { planId, autoContinue }),
    [invokeAction],
  );
  const skipPlanStep = useCallback(
    (planId: string, position: number, executionId?: string) =>
      invokeAction('plan-edit', {
        planId,
        position,
        action: 'skip',
        ...(executionId ? { executionId } : {}),
      }),
    [invokeAction],
  );

  const clearActionError = useCallback(() => setActionErrorKey(null), []);

  return {
    group: ownGroup,
    verified,
    hostReadAt: verified ? loaded?.readAt : undefined,
    activeDeviceId,
    hostOnline,
    loading: sameTarget ? loading : false,
    errorKey: sameTarget ? errorKey : null,
    actionErrorKey: sameTarget ? actionErrorKey : null,
    busyAction: sameTarget ? busyAction : null,
    pendingSends,
    failedSends,
    messageKeys,
    clearActionError,
    reload,
    outboxScope,
    sendMessage,
    resendEntry,
    stopRound,
    continueRound,
    markRead,
    startPlan,
    dismissPlan,
    continuePlan,
    retryPlan,
    setPlanAutoContinue,
    skipPlanStep,
  };
}
