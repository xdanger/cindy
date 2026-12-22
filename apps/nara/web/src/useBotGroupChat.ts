import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BOT_GROUP_REMOTE_COLLECTION_ID,
  botGroupQuoteFromMessage,
  type BotGroupMessageView,
  type BotGroupMention,
  type BotGroupRemoteChatData,
} from '@cindy/maker-shared/botGroupChat';
import { latestBotGroupMainReadMessage } from '@cindy/maker-shared/botGroupPresentation';
import type { BotGroupTrackedMention } from '@cindy/maker-shared/botGroupMentions';
import type { NaraSerializedAttachment } from './attachments';
import { api } from './api';
import {
  failedSendGenerations,
  groupConversationId,
  putFailedSend,
  removeFailedSends,
  useStoredFailedSends,
  type FailedSend,
} from './failedSends';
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
import { isUncertainDeliveryError } from './net/tabSyncHub';
import type { RunnerDevice } from './types';
import { useDocumentVisible } from './useDocumentVisible';

const DETAIL_REFRESH_COALESCE_MS = 150;

export interface PendingBotGroupSend {
  clientId: string;
  message: BotGroupMessageView;
  afterSequence: number;
  acked: boolean;
}

interface GroupOutbox {
  pendingSends: PendingBotGroupSend[];
  messageKeys: ReadonlyMap<string, string>;
}

const EMPTY_OUTBOX: GroupOutbox = { pendingSends: [], messageKeys: new Map() };

export function hasSameFiles(sent: BotGroupMessageView, echo: BotGroupMessageView): boolean {
  return sent.attachments.every((file, index) => {
    const other = echo.attachments[index];
    const { originalName } = file as Partial<NaraSerializedAttachment>;
    return (
      other !== undefined &&
      other.size === file.size &&
      (other.name === file.name || other.name === originalName)
    );
  });
}

export function reconcileGroupSends(
  outbox: GroupOutbox,
  messages: readonly BotGroupMessageView[],
  matches: (sent: BotGroupMessageView, echo: BotGroupMessageView) => boolean = () => true,
): GroupOutbox {
  const messageKeys = new Map<string, string>();
  for (const message of messages) {
    const key = outbox.messageKeys.get(message.id);
    if (key) messageKeys.set(message.id, key);
  }
  const pendingSends = outbox.pendingSends.filter(({ message, afterSequence }) => {
    const echo = messages.find((candidate) =>
      candidate.sequence > afterSequence &&
      (!messageKeys.has(candidate.id) || messageKeys.get(candidate.id) === message.id) &&
      !candidate.threadRootId &&
      candidate.authorKind === 'user' &&
      candidate.isSelf !== false &&
      candidate.content.trim() === message.content &&
      (!candidate.quote || candidate.quote.messageId === message.quote?.messageId) &&
      candidate.attachments.length === message.attachments.length &&
      matches(message, candidate),
    );
    if (!echo) return true;
    messageKeys.set(echo.id, message.id);
    return false;
  });
  return { pendingSends, messageKeys };
}

function groupSendMessage({
  clientId,
  text,
  mentions,
  quote,
  attachments,
  placedAfter,
  createdAt,
  self,
}: {
  clientId: string;
  text: string;
  mentions: BotGroupMention;
  quote: BotGroupMessageView | null;
  attachments: readonly NaraSerializedAttachment[];
  placedAfter: number;
  createdAt: number;
  self: BotGroupMessageView | undefined;
}): BotGroupMessageView {
  return {
    id: `pending:${clientId}`,
    sequence: placedAfter + 1,
    kind: 'message',
    authorKind: 'user',
    authorName: self?.authorName ?? '',
    authorBotId: self?.authorBotId ?? null,
    isSelf: true,
    content: text,
    mentions,
    ...(quote ? { quote: botGroupQuoteFromMessage(quote) } : {}),
    attachments: attachments.map((item) => ({ ...item, url: item.url ?? null })),
    noticeCode: null,
    planId: null,
    files: [],
    createdAt,
  };
}

const latestSelfMessage = (messages: readonly BotGroupMessageView[]) =>
  [...messages].reverse().find((msg) => msg.authorKind === 'user' && msg.isSelf !== false);

const lastSequence = (messages: readonly BotGroupMessageView[]) =>
  messages.reduce((last, msg) => Math.max(last, msg.sequence), 0);

export interface FailedBotGroupSend {
  send: FailedSend;
  placedAfter: number;
  message: BotGroupMessageView;
}

export interface SendBotGroupMessageParams {
  text: string;
  mentions: BotGroupMention;
  trackedMentions?: BotGroupTrackedMention[];
  quote?: BotGroupMessageView | null;
  attachments?: readonly NaraSerializedAttachment[];
  clientId?: string;
  afterSequence?: number;
  uncertain?: boolean;
  keepFailed?: boolean;
}

export interface SendBotGroupMessageResult {
  ok: boolean;
  kept?: boolean;
  uncertain?: boolean;
  clientId: string;
}

export interface UseBotGroupChatResult {
  group: BotGroupRemoteChatData | null;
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
  sendMessage: (params: SendBotGroupMessageParams) => Promise<SendBotGroupMessageResult>;
  retryFailedSend: (send: FailedSend) => Promise<SendBotGroupMessageResult>;
  removeFailedSend: (send: FailedSend) => void;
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
  const [group, setGroup] = useState<BotGroupRemoteChatData | null>(() =>
    authenticated && accountScope && groupId ? peekCachedBotGroupDetail(accountScope, groupId) : null,
  );
  const [loading, setLoading] = useState(false);
  const [errorKey, setErrorKey] = useState<BotGroupUserErrorKey | null>(null);
  const [actionErrorKey, setActionErrorKey] = useState<BotGroupUserErrorKey | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [{ pendingSends, messageKeys }, setOutbox] = useState(EMPTY_OUTBOX);
  const failedScope = accountScope ?? '';
  const failedConversation = groupId ? groupConversationId(groupId) : '';
  const storedFailedSends = useStoredFailedSends(failedScope, failedConversation);
  const [failedHosts, setFailedHosts] = useState<ReadonlySet<string>>(() => new Set());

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
      if (!failedHosts.has(id) && isRunnerConnectable(runnerById.get(id))) {
        return id;
      }
    }
    for (const id of orderedCandidateDeviceIds) {
      if (isRunnerConnectable(runnerById.get(id))) return id;
    }
    return orderedCandidateDeviceIds[0] ?? null;
  }, [orderedCandidateDeviceIds, failedHosts, runnerById]);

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
    setFailedHosts(new Set());
    setOutbox(EMPTY_OUTBOX);
    setActionErrorKey(null);
    setErrorKey(null);
    setBusyAction(null);
    if (!authenticated || !accountScope || !groupId) {
      setGroup(null);
      return;
    }
    setGroup(peekCachedBotGroupDetail(accountScope, groupId));
  }, [authenticated, accountScope, groupId]);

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
              !failedHosts.has(id) &&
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
    [authenticated, groupId, runnerById, orderedCandidateDeviceIds, failedHosts],
  );

  const reload = useCallback(async () => {
    await loadFromHost(activeDeviceId, true);
  }, [loadFromHost, activeDeviceId]);

  useEffect(() => {
    if (!authenticated || !groupId || !activeDeviceId || !hostOnline) return;
    void loadFromHost(activeDeviceId, true);
  }, [authenticated, groupId, activeDeviceId, hostOnline, loadFromHost]);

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
      group ||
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
  }, [group, loading, errorKey, authenticated, documentVisible, groupId, activeDeviceId, hostOnline, loadFromHost]);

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

  const sendMessage = useCallback(
    async (params: SendBotGroupMessageParams): Promise<SendBotGroupMessageResult> => {
      const clientId = params.clientId ?? randomUuid();
      const text = params.text.trim();
      const attachments = params.attachments ?? [];
      if (!authenticated || !groupId || (!text && attachments.length === 0)) {
        return { ok: false, clientId };
      }
      const { mentions, quote = null, keepFailed = true } = params;
      const startEpoch = groupEpochRef.current;
      const expectedGenerations = failedSendGenerations(failedScope);
      const messages = group?.messages ?? [];
      const placedAfter = lastSequence(messages);
      const afterSequence = params.afterSequence ?? placedAfter;
      const createdAt = Date.now();
      const fail = (
        reason: BotGroupUserErrorKey,
        deviceId: string,
        uncertain: boolean,
      ): SendBotGroupMessageResult => {
        const kept =
          keepFailed &&
          putFailedSend(
            failedScope,
            failedConversation,
            {
              clientId,
              createdAt,
              text,
              attachments: [...attachments],
              deviceId,
              reason,
              ...(uncertain ? { uncertain } : {}),
              group: {
                mentions,
                trackedMentions: params.trackedMentions ?? [],
                quote,
                afterSequence,
                placedAfter,
              },
            },
            { expectedGenerations },
          );
        if (!kept && groupEpochRef.current === startEpoch) setActionErrorKey(reason);
        return { ok: false, kept, uncertain, clientId };
      };
      if (!activeDeviceId || !hostOnline) {
        return fail('botGroup.state.offline', activeDeviceId ?? '', params.uncertain === true);
      }
      const targetDeviceId = activeDeviceId;
      const pending: PendingBotGroupSend = {
        clientId,
        afterSequence,
        acked: false,
        message: groupSendMessage({
          clientId,
          text,
          mentions,
          quote,
          attachments,
          placedAfter,
          createdAt,
          self: latestSelfMessage(messages),
        }),
      };
      setOutbox((prev) => {
        const next = { ...prev, pendingSends: [...prev.pendingSends, pending] };
        return params.clientId ? reconcileGroupSends(next, messages) : next;
      });
      setActionErrorKey(null);
      try {
        await invokeRemoteBotGroupAction(targetDeviceId, groupId, 'send', localeRef.current, {
          text,
          mentions,
          clientId,
          ...(quote ? { quote: { messageId: quote.id } } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        });
      } catch (err) {
        const uncertain = params.uncertain === true || isUncertainDeliveryError(err);
        const result = fail(resolveBotGroupErrorKey(err, 'send'), targetDeviceId, uncertain);
        if (groupEpochRef.current === startEpoch) {
          setOutbox((prev) => ({
            ...prev,
            pendingSends: prev.pendingSends.filter((item) => item.clientId !== clientId),
          }));
        }
        return result;
      }
      removeFailedSends(failedScope, failedConversation, new Set([clientId]));
      if (groupEpochRef.current !== startEpoch) return { ok: true, clientId };
      setOutbox((prev) => ({
        ...prev,
        pendingSends: prev.pendingSends.map((item) =>
          item.clientId === clientId ? { ...item, acked: true } : item,
        ),
      }));
      if (activeDeviceIdRef.current === targetDeviceId) {
        await loadFromHost(targetDeviceId, false);
      }
      return { ok: true, clientId };
    },
    [
      authenticated,
      groupId,
      group,
      activeDeviceId,
      hostOnline,
      loadFromHost,
      failedScope,
      failedConversation,
    ],
  );

  const failedSends = useMemo<FailedBotGroupSend[]>(() => {
    const self = latestSelfMessage(group?.messages ?? []);
    const sending = new Set(pendingSends.map((send) => send.clientId));
    return storedFailedSends.flatMap((send) => {
      if (!send.group || sending.has(send.clientId)) return [];
      const { mentions, quote, placedAfter } = send.group;
      return [
        {
          send,
          placedAfter,
          message: groupSendMessage({ ...send, mentions, quote, placedAfter, self }),
        },
      ];
    });
  }, [storedFailedSends, pendingSends, group]);

  useEffect(() => {
    const unsure = failedSends.filter(({ send }) => send.uncertain);
    if (!group || group.id !== groupId || unsure.length === 0) return;
    const waiting = unsure.map(({ send, message }) => ({
      clientId: send.clientId,
      afterSequence: send.group?.afterSequence ?? 0,
      acked: false,
      message,
    }));
    const next = reconcileGroupSends({ pendingSends: waiting, messageKeys }, group.messages, hasSameFiles);
    if (next.pendingSends.length === waiting.length) return;
    const left = new Set(next.pendingSends.map((send) => send.clientId));
    removeFailedSends(
      failedScope,
      failedConversation,
      new Set(waiting.flatMap(({ clientId }) => (left.has(clientId) ? [] : [clientId]))),
    );
    setOutbox((prev) => ({
      ...prev,
      messageKeys: new Map([...prev.messageKeys, ...next.messageKeys]),
    }));
  }, [failedSends, group, groupId, messageKeys, failedScope, failedConversation]);

  const retryFailedSend = useCallback(
    (send: FailedSend) =>
      sendMessage({
        ...send,
        mentions: send.group?.mentions ?? { all: false, botIds: [] },
        trackedMentions: send.group?.trackedMentions,
        quote: send.group?.quote,
        afterSequence: send.uncertain ? send.group?.afterSequence : undefined,
      }),
    [sendMessage],
  );

  const removeFailedSend = useCallback(
    (send: FailedSend) =>
      removeFailedSends(failedScope, failedConversation, new Set([send.clientId])),
    [failedScope, failedConversation],
  );

  const markRead = useCallback(
    async (detailOverride?: BotGroupRemoteChatData | null) => {
      const target = detailOverride ?? group;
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
    [authenticated, groupId, activeDeviceId, hostOnline, group],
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
    group,
    activeDeviceId,
    hostOnline,
    loading,
    errorKey,
    actionErrorKey,
    busyAction,
    pendingSends,
    failedSends,
    messageKeys,
    clearActionError,
    reload,
    sendMessage,
    retryFailedSend,
    removeFailedSend,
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
