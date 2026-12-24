import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, ArrowDown } from 'lucide-react';
import {
  canPostNewBotGroupTopic,
  type BotGroupMemberView,
  type BotGroupMessageView,
  type BotGroupRemoteChatData,
} from '@cindy/maker-shared/botGroupChat';
import {
  ambiguousBotGroupMentionLabels,
  BOT_GROUP_BOT_BROADCAST_LABELS,
  BOT_GROUP_BROADCAST_MENTION_LABELS,
  resolveBotGroupMentions,
} from '@cindy/maker-shared/botGroupMentions';
import {
  botGroupRichAnswerMentions,
  canMentionAllInBotGroup,
  chatGroupMentionRoster,
} from '@cindy/maker-shared/botGroupPresentation';
import {
  BOT_MESSAGE_TIME_GROUP_MS,
  formatBotTimelineDate,
  isSameBotTimelineDay,
} from '@cindy/maker-shared/botTimeline';
import { readGroupSelectionQuotes, useGroupSelectionQuotes } from '../../groupSelectionQuotes';
import {
  ATTACHMENT_LOST,
  dropOutboxFiles,
  groupConversationId,
  outboxFiles,
  type OutboxEntry,
} from '../../outbox';
import { readFilesToRestore, withdrawOutboxEntry } from '../../outboxRunner';
import { useI18n } from '../../i18n';
import type { FilePreviewTarget } from '../../filePreview';
import { lazyView } from '../../lazyView';
import {
  resolveBotGroupExternal,
  resolveBotGroupPictureUrl,
  resolveBotGroupSidebarMembers,
  resolveBotGroupTitle,
  type BotGroupExecutionTier,
  type BotGroupLocalReadState,
  type BotGroupUserErrorKey,
  type UnifiedBotGroup,
} from '../../net/botGroups';
import { RichAnswerHostProvider, type RichAnswerHost } from '../../richAnswerHost';
import type { ComposerSendMode } from '../../shortcuts';
import type { BuddyProfile, RunnerDevice } from '../../types';
import { useBotGroupChat } from '../../useBotGroupChat';
import { useDocumentVisible } from '../../useDocumentVisible';
import type { LightboxImageTarget } from '../DesktopMediaViews';
import { ImageLightbox } from '../attachments/ImageLightbox';
import { OutboxMarker } from '../OutboxMarker';
import { SelectionToolbar } from '../SelectionToolbar';
import { BotGroupComposer, type BotGroupComposerHandle } from './BotGroupComposer';
import { BotGroupHeader } from './BotGroupHeader';
import { BotGroupLiveStrip } from './BotGroupLiveStrip';
import { BotGroupMessageRow } from './BotGroupMessageRow';
import { BotGroupPlanFollowUpRow } from './BotGroupPlanCard';

const FilePreviewModal = lazyView(
  () => import('../FilePreviewModal'),
  (mod) => mod.FilePreviewModal,
);

const NEAR_BOTTOM_PX = 72;
const MARK_READ_DEBOUNCE_MS = 300;
const LOCATE_FLASH_MS = 1_400;

type TimelineBlock =
  | { kind: 'date'; key: string; label: string }
  | { kind: 'unread'; key: string }
  | { kind: 'joined'; key: string; names: string[] }
  | { kind: 'message'; key: string; message: BotGroupMessageView; continued: boolean };

function compareSeq(a: string | undefined, b: string | undefined): number {
  if (!a || !b) return 0;
  try {
    const ba = BigInt(a);
    const bb = BigInt(b);
    return ba > bb ? 1 : ba < bb ? -1 : 0;
  } catch {
    return a.localeCompare(b);
  }
}

type RichAnswerAuthor = Pick<BotGroupMessageView, 'authorKind' | 'authorBotId'>;

function AuthorAnswerHost({
  stateScope,
  authorKind,
  authorBotId,
  onSend,
  children,
}: RichAnswerAuthor & {
  stateScope: string;
  onSend: ((text: string, source: RichAnswerAuthor) => Promise<boolean>) | null;
  children: ReactNode;
}) {
  const host = useMemo<RichAnswerHost>(
    () => ({
      stateScope,
      send: onSend && ((text) => onSend(text, { authorKind, authorBotId })),
      callPlugin: null,
    }),
    [stateScope, authorKind, authorBotId, onSend],
  );
  return <RichAnswerHostProvider value={host}>{children}</RichAnswerHostProvider>;
}

export function BotGroupChatView({
  authenticated,
  accountScope,
  groupId,
  preferredDeviceId,
  unifiedGroup,
  buddies,
  runners,
  sendMode,
  allowMarkRead = true,
  isMobile,
  leadingControl,
  onDetailLoaded,
  onReadRecorded,
  selfName,
  onToast,
}: {
  authenticated: boolean;
  accountScope: string | null;
  groupId: string;
  preferredDeviceId?: string | null;
  unifiedGroup: UnifiedBotGroup | null;
  buddies: readonly BuddyProfile[];
  runners: readonly RunnerDevice[];
  sendMode: ComposerSendMode;
  allowMarkRead?: boolean;
  isMobile: boolean;
  leadingControl?: ReactNode;
  onDetailLoaded?: (
    deviceId: string,
    detail: BotGroupRemoteChatData,
    executionTier?: BotGroupExecutionTier,
  ) => void;
  onReadRecorded?: (groupId: string, patch: BotGroupLocalReadState) => void;
  selfName?: string;
  onToast?: (message: string, kind: 'info' | 'error') => void;
}) {
  const { t, locale } = useI18n();
  const documentVisible = useDocumentVisible();
  const {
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
    sendMessage,
    outboxScope,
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
  } = useBotGroupChat({
    authenticated,
    accountScope,
    groupId,
    preferredDeviceId,
    unifiedGroup,
    runners,
    onDetailLoaded,
    onReadRecorded,
  });

  const [quoteState, setQuoteState] = useState<{
    groupId: string;
    message: BotGroupMessageView;
  } | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [lightboxTarget, setLightboxTarget] = useState<LightboxImageTarget | null>(null);
  const [filePreviewTarget, setFilePreviewTarget] = useState<FilePreviewTarget | null>(null);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const [initialReadSeq, setInitialReadSeq] = useState<string | null>(null);
  const quoteTarget = quoteState?.groupId === groupId ? quoteState.message : null;
  const { quotes: selectionQuotes, update: updateSelectionQuotes } = useGroupSelectionQuotes(
    accountScope ?? '',
    groupId,
  );

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const columnRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<BotGroupComposerHandle | null>(null);
  const groupIdRef = useRef(groupId);
  groupIdRef.current = groupId;
  const isNearBottomRef = useRef(true);
  const hasScrolledInitialRef = useRef<string | null>(null);
  const lastTailKeyRef = useRef<string>('');
  const tailScrollRef = useRef(false);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useLayoutEffect(() => {
    setHighlightedId(null);
    setLightboxTarget(null);
    setFilePreviewTarget(null);
    setShowJumpLatest(false);
    setInitialReadSeq(null);
    isNearBottomRef.current = true;
    hasScrolledInitialRef.current = null;
    lastTailKeyRef.current = '';
    tailScrollRef.current = false;
  }, [groupId]);

  useEffect(() => {
    if (!group || initialReadSeq !== null) return;
    if (group.serverBacked && group.readSequence && (group.serverUnread?.count ?? 0) > 0) {
      setInitialReadSeq(group.readSequence);
    }
  }, [group, initialReadSeq]);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current);
    };
  }, []);

  const scrollToBottom = useCallback((instant: boolean) => {
    const el = scrollRef.current;
    if (!el) return;
    const reduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: instant || reduced ? 'auto' : 'smooth',
    });
    isNearBottomRef.current = true;
    setShowJumpLatest(false);
  }, []);

  const visibleMessages = useMemo(
    () => (group ? group.messages.filter((m) => !m.threadRootId) : []),
    [group],
  );

  const latestTailKey = useMemo(() => {
    const lastMsg = visibleMessages.at(-1);
    const lastPending = pendingSends.at(-1);
    const failedKey = failedSends.map(({ entry }) => `${entry.clientId}@${entry.createdAt}`).join();
    return `${lastMsg?.id ?? ''}:${lastMsg?.sequence ?? ''}:${lastPending?.clientId ?? ''}:${failedKey}`;
  }, [visibleMessages, pendingSends, failedSends]);

  useLayoutEffect(() => {
    if (!group) return;
    if (hasScrolledInitialRef.current !== group.id) {
      hasScrolledInitialRef.current = group.id;
      lastTailKeyRef.current = latestTailKey;
      requestAnimationFrame(() => scrollToBottom(true));
      return;
    }
    if (latestTailKey !== lastTailKeyRef.current) {
      lastTailKeyRef.current = latestTailKey;
      if (isNearBottomRef.current || pendingSends.length > 0) {
        tailScrollRef.current = true;
        requestAnimationFrame(() => scrollToBottom(false));
      } else {
        setShowJumpLatest(true);
      }
    }
  }, [group, latestTailKey, pendingSends.length, scrollToBottom]);

  useEffect(() => {
    if (!group || !allowMarkRead || !documentVisible || !hostOnline) return undefined;
    if (!isNearBottomRef.current) return undefined;
    const timer = setTimeout(() => {
      if (isNearBottomRef.current) {
        void markRead(group);
      }
    }, MARK_READ_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [group, latestTailKey, allowMarkRead, documentVisible, hostOnline, markRead]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distance <= NEAR_BOTTOM_PX;
    isNearBottomRef.current = near;
    setShowJumpLatest(!near);
    if (near && group && allowMarkRead && documentVisible && hostOnline) {
      void markRead(group);
    }
  }, [group, allowMarkRead, documentVisible, hostOnline, markRead]);
  const handleScrollRef = useRef(handleScroll);
  handleScrollRef.current = handleScroll;

  useEffect(() => {
    const column = columnRef.current;
    if (!column || typeof ResizeObserver === 'undefined') return undefined;
    let height = 0;
    const observer = new ResizeObserver(() => {
      const next = column.getBoundingClientRect().height;
      const grew = next > height;
      height = next;
      const smooth = tailScrollRef.current;
      tailScrollRef.current = false;
      if (grew && isNearBottomRef.current) scrollToBottom(!smooth);
      else handleScrollRef.current();
    });
    observer.observe(column);
    return () => observer.disconnect();
  }, [groupId, scrollToBottom]);

  const selfMember = useMemo(
    () => group?.members.find((m) => m.isSelf === true) ?? null,
    [group],
  );
  const canPostTopic = useMemo(
    () =>
      group
        ? canPostNewBotGroupTopic({
            chatMode: group.chatMode,
            topicPostPermission: group.topicPostPermission,
            viewerRole: selfMember?.role,
          })
        : true,
    [group, selfMember],
  );
  const canExecute = Boolean(
    group &&
      hostOnline &&
      !group.archived &&
      !group.dissolvedAt &&
      group.supportsGroupExecution !== false &&
      canPostTopic,
  );

  const mentionLabels = useMemo(() => {
    if (!group) return [];
    const labels = new Set<string>([
      ...BOT_GROUP_BROADCAST_MENTION_LABELS,
      ...BOT_GROUP_BOT_BROADCAST_LABELS,
      t('botGroup.composer.everyone'),
      t('botGroup.composer.allBuddies'),
    ]);
    for (const member of group.members) {
      if (member.name.trim()) labels.add(member.name.trim());
      if (member.displayName?.trim()) labels.add(member.displayName.trim());
      if (member.nickname?.trim()) labels.add(member.nickname.trim());
    }
    return [...labels];
  }, [group, t]);

  const mentionRoster = useMemo(
    () =>
      group
        ? chatGroupMentionRoster(
            group.members,
            group.conversationKind === 'direct' ? 'direct' : undefined,
            group.assistantEnabled !== false,
          )
        : [],
    [group],
  );

  const handleRichAnswerSend = useCallback(
    async (text: string, source: RichAnswerAuthor): Promise<boolean> => {
      if (!canExecute || !group) return false;
      const allLabels = [...BOT_GROUP_BROADCAST_MENTION_LABELS, t('botGroup.composer.everyone')];
      const allBotLabels = [...BOT_GROUP_BOT_BROADCAST_LABELS, t('botGroup.composer.allBuddies')];
      const everyLabel = {
        members: chatGroupMentionRoster(group.members),
        allLabels,
        allBotLabels,
      };
      const named = resolveBotGroupMentions(text, everyLabel);
      const namesSomeone =
        named.all ||
        named.allBots ||
        named.botIds.length > 0 ||
        ambiguousBotGroupMentionLabels(text, everyLabel).length > 0;
      const mentions = namesSomeone
        ? resolveBotGroupMentions(text, {
            members: mentionRoster,
            allLabels: canMentionAllInBotGroup(group) ? allLabels : [],
            allBotLabels:
              group.supportsMentionAudiences === true && group.allowMentionAllBots === true
                ? allBotLabels
                : [],
          })
        : botGroupRichAnswerMentions({
            direct: group.conversationKind === 'direct',
            ...source,
            members: mentionRoster,
          });
      return sendMessage({ text, mentions });
    },
    [canExecute, group, mentionRoster, sendMessage, t],
  );

  const answerScope = `${accountScope ?? 'anon'}:bot-group:${groupId}`;

  const handleJumpToMessage = useCallback((messageId: string) => {
    const container = scrollRef.current;
    if (!container) return;
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(messageId)
        : messageId.replace(/"/g, '\\"');
    const target = container.querySelector<HTMLElement>(`[data-bot-group-msg-id="${escaped}"]`);
    if (!target) return;
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setHighlightedId(messageId);
    if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => setHighlightedId(null), LOCATE_FLASH_MS);
  }, []);

  const readSelectionQuotes = useCallback(
    (range: Range) => (scrollRef.current ? readGroupSelectionQuotes(scrollRef.current, range) : []),
    [],
  );
  const canQuoteSelection = useCallback(
    (range: Range) => readSelectionQuotes(range).length > 0,
    [readSelectionQuotes],
  );
  const handleAddSelection = useCallback(
    (_markdown: string, range: Range) => {
      const added = readSelectionQuotes(range);
      if (added.length === 0) return false;
      updateSelectionQuotes((present) => [...present, ...added]);
      window.getSelection()?.removeAllRanges();
      composerRef.current?.focus();
      return true;
    },
    [readSelectionQuotes, updateSelectionQuotes],
  );
  const handleSelectionCopied = useCallback(
    (kind: 'markdown' | 'styled', ok: boolean) =>
      onToast?.(
        t(
          !ok
            ? 'selection.copyFailed'
            : kind === 'styled'
              ? 'selection.copiedStyled'
              : 'selection.copiedMarkdown',
        ),
        ok ? 'info' : 'error',
      ),
    [onToast, t],
  );

  const handleMentionMember = useCallback((member: BotGroupMemberView) => {
    composerRef.current?.insertMemberMention(member);
  }, []);

  const timelineBlocks = useMemo<TimelineBlock[]>(() => {
    if (!group) return [];
    const blocks: TimelineBlock[] = [];
    const now = Date.now();
    let prevDateTs: number | null = null;
    let prevMsg: BotGroupMessageView | null = null;
    let unreadInserted = false;
    let joinedNames: string[] = [];
    let joinedFirstId = '';

    const flushJoined = () => {
      if (joinedNames.length === 0) return;
      blocks.push({ kind: 'joined', key: `joined:${joinedFirstId}`, names: joinedNames });
      joinedNames = [];
      joinedFirstId = '';
    };

    const failed = [...failedSends].sort((a, b) => a.placedAfter - b.placedAfter);
    const ordered: BotGroupMessageView[] = [];
    for (const msg of visibleMessages) {
      while (failed[0] && failed[0].placedAfter < msg.sequence) ordered.push(failed.shift()!.message);
      ordered.push(msg);
    }
    ordered.push(...failed.map(({ message }) => message));

    for (const msg of [...ordered, ...pendingSends.map((send) => send.message)]) {
      if (msg.kind === 'notice' && msg.authorKind === 'system' && msg.noticeCode === 'member-joined') {
        if (!joinedFirstId) joinedFirstId = msg.id;
        const name = msg.authorName.trim() || msg.content.trim();
        if (name && !joinedNames.includes(name)) joinedNames.push(name);
        prevMsg = null;
        continue;
      }
      flushJoined();

      if (prevDateTs === null || !isSameBotTimelineDay(prevDateTs, msg.createdAt)) {
        blocks.push({
          kind: 'date',
          key: `date:${msg.id}`,
          label: formatBotTimelineDate(msg.createdAt, locale, now),
        });
        prevDateTs = msg.createdAt;
        prevMsg = null;
      }

      if (
        !unreadInserted &&
        initialReadSeq &&
        msg.serverSequence &&
        compareSeq(msg.serverSequence, initialReadSeq) > 0
      ) {
        unreadInserted = true;
        blocks.push({ kind: 'unread', key: `unread:${msg.id}` });
        prevMsg = null;
      }

      const sameAuthor =
        prevMsg !== null &&
        (msg.entryMode ?? group.chatMode) !== 'topic' &&
        !prevMsg.replyCount &&
        prevMsg.kind === 'message' &&
        msg.kind === 'message' &&
        prevMsg.authorKind === msg.authorKind &&
        (prevMsg.isSelf !== false) === (msg.isSelf !== false) &&
        prevMsg.authorBotId === msg.authorBotId &&
        prevMsg.authorName === msg.authorName &&
        msg.createdAt - prevMsg.createdAt < BOT_MESSAGE_TIME_GROUP_MS;

      blocks.push({
        kind: 'message',
        key: messageKeys.get(msg.id) ?? msg.id,
        message: msg,
        continued: sameAuthor,
      });
      prevMsg = msg.kind === 'message' ? msg : null;
    }
    flushJoined();
    return blocks;
  }, [group, visibleMessages, locale, initialReadSeq, pendingSends, failedSends, messageKeys]);

  const renderMarker = (entry: OutboxEntry, inFlight = false) => {
    const failed = entry.state === 'failed';
    const conversation = groupConversationId(groupId);
    return (
      <OutboxMarker
        state={failed ? 'failed' : inFlight ? 'sending' : 'waiting'}
        reason={
          failed
            ? entry.held
              ? t('outbox.held')
              : entry.reason === ATTACHMENT_LOST
                ? t('outbox.attachmentLost')
                : entry.reason
                  ? t(entry.reason as BotGroupUserErrorKey)
                  : undefined
            : inFlight
              ? undefined
              : t('outbox.waitingTurn')
        }
        editDisabled={
          entry.deviceId !== activeDeviceId && outboxFiles(entry).some(({ file }) => !file)
        }
        onRetry={failed ? () => resendEntry(entry) : undefined}
        onEdit={async () => {
          const files = outboxFiles(entry);
          const local = await readFilesToRestore(outboxScope, conversation, entry);
          if (!local || !composerRef.current || groupIdRef.current !== groupId) return;
          if (!composerRef.current.hasRoomFor(files.length + local.length)) return;
          const taken = withdrawOutboxEntry(outboxScope, conversation, entry.clientId);
          if (!taken) return;
          composerRef.current.restore(taken, files);
          composerRef.current.addFiles(groupId, local.flatMap(({ file }) => file ?? []));
          dropOutboxFiles(outboxScope, local);
        }}
        onDelete={() =>
          withdrawOutboxEntry(outboxScope, conversation, entry.clientId, { discard: true })
        }
      />
    );
  };

  const waitingPlan = useMemo(
    () => group?.plans.find((plan) => plan.status === 'waiting') ?? null,
    [group],
  );

  const fallbackTitle = unifiedGroup ? resolveBotGroupTitle(unifiedGroup, locale) : groupId;
  const fallbackMembers = useMemo(
    () =>
      unifiedGroup ? resolveBotGroupSidebarMembers(unifiedGroup, buddies, locale, group) : [],
    [unifiedGroup, buddies, locale, group],
  );
  const fallbackPictureUrl = unifiedGroup ? resolveBotGroupPictureUrl(unifiedGroup) : null;
  const fallbackExternal = unifiedGroup ? resolveBotGroupExternal(unifiedGroup, group) : false;

  return (
    <div className="nara-thread-view nara-bg-view">
      <BotGroupHeader
        group={group}
        fallbackTitle={fallbackTitle}
        fallbackMembers={fallbackMembers}
        fallbackPictureUrl={fallbackPictureUrl}
        fallbackExternal={fallbackExternal}
        executorId={activeDeviceId}
        hostOnline={hostOnline}
        canMention={canExecute}
        isMobile={isMobile}
        leadingControl={leadingControl}
        onMentionMember={handleMentionMember}
      />

      <div className="nara-thread-body-wrap">
        <div
          ref={scrollRef}
          className="nara-thread-scroll nara-bg-scroll"
          onScroll={handleScroll}
        >
          <div ref={columnRef} className="nara-thread-column nara-bg-column">
            {group?.hasMoreBefore && (
              <div className="nara-bg-older-note">{t('botGroup.timeline.olderOnDesktop')}</div>
            )}

            {!group && loading && (
              <div className="nara-bg-empty-state">
                <span className="nara-bg-live-dot" aria-hidden="true" />
              </div>
            )}

            {!group && !loading && errorKey && (
              <div className="nara-bg-error-state">
                <AlertCircle size={16} aria-hidden="true" />
                <span>{t(errorKey)}</span>
              </div>
            )}

            {group && timelineBlocks.length === 0 && pendingSends.length === 0 && (
              <div className="nara-bg-empty-state">{t('botGroup.preview.empty')}</div>
            )}

            {group &&
              timelineBlocks.map((block) => {
                if (block.kind === 'date') {
                  return (
                    <div key={block.key} className="nara-bg-divider">
                      <span className="nara-bg-divider-line" />
                      <span className="nara-bg-divider-label">{block.label}</span>
                      <span className="nara-bg-divider-line" />
                    </div>
                  );
                }
                if (block.kind === 'unread') {
                  return (
                    <div key={block.key} className="nara-bg-unread-divider">
                      <span className="nara-bg-unread-divider-line" />
                      <span className="nara-bg-unread-divider-label">
                        {t('botGroup.timeline.newMessages')}
                      </span>
                      <span className="nara-bg-unread-divider-line" />
                    </div>
                  );
                }
                if (block.kind === 'joined') {
                  const shown = block.names.slice(0, 3).join(', ');
                  const extra = block.names.length - 3;
                  const label =
                    extra > 0
                      ? t('botGroup.timeline.joinedMore', { names: shown, count: extra })
                      : t('botGroup.timeline.joined', { names: shown });
                  return (
                    <div key={block.key} className="nara-bg-divider">
                      <span className="nara-bg-divider-line" />
                      <span className="nara-bg-divider-label">{label}</span>
                      <span className="nara-bg-divider-line" />
                    </div>
                  );
                }
                const failed = failedSends.find((send) => send.message === block.message);
                const pending = pendingSends.find((send) => send.message === block.message);
                const outboxEntry = failed?.entry ?? pending?.entry;
                return (
                  <AuthorAnswerHost
                    key={block.key}
                    stateScope={answerScope}
                    authorKind={block.message.authorKind}
                    authorBotId={block.message.authorBotId}
                    onSend={canExecute ? handleRichAnswerSend : null}
                  >
                    <BotGroupMessageRow
                      failed={Boolean(failed)}
                      marker={outboxEntry && renderMarker(outboxEntry, pending?.inFlight)}
                      group={group}
                      message={block.message}
                      pending={pending}
                      continued={block.continued}
                      mentionLabels={mentionLabels}
                      selfName={selfName}
                      executorId={activeDeviceId}
                      hostOnline={hostOnline}
                      canExecute={canExecute}
                      canQuote={canExecute}
                      busyAction={busyAction}
                      highlighted={highlightedId === block.message.id}
                      onQuote={(msg) => {
                        setQuoteState({ groupId, message: msg });
                        composerRef.current?.focus();
                      }}
                      onJumpToMessage={handleJumpToMessage}
                      onMentionAuthor={handleMentionMember}
                      onContinueRound={() => void continueRound()}
                      onStartPlan={(planId) => void startPlan(planId)}
                      onDismissPlan={(planId) => void dismissPlan(planId)}
                      onSetPlanAutoContinue={(planId, next) =>
                        void setPlanAutoContinue(planId, next)
                      }
                      onSkipPlanStep={(planId, pos, executionId) =>
                        void skipPlanStep(planId, pos, executionId)
                      }
                      onOpenLightbox={setLightboxTarget}
                      onOpenFile={setFilePreviewTarget}
                    />
                  </AuthorAnswerHost>
                );
              })}

            {group && waitingPlan && (
              <BotGroupPlanFollowUpRow
                plan={waitingPlan}
                canExecute={canExecute}
                busyAction={busyAction}
                onContinue={(planId) => void continuePlan(planId)}
                onRetry={(planId) => void retryPlan(planId)}
                onStop={() => void stopRound()}
              />
            )}

            {group && (
              <BotGroupLiveStrip
                group={group}
                executorId={activeDeviceId}
                hostOnline={hostOnline}
                busyAction={busyAction}
                onStop={() => void stopRound()}
              />
            )}
          </div>
        </div>

        {showJumpLatest && (
          <button
            type="button"
            className="nara-bg-jump-pill"
            onClick={() => scrollToBottom(false)}
            aria-label={t('botGroup.timeline.jumpLatest')}
            title={t('botGroup.timeline.jumpLatest')}
          >
            <ArrowDown size={14} />
          </button>
        )}
      </div>

      {actionErrorKey && (
        <div className="nara-bg-action-error" role="alert">
          <AlertCircle size={14} aria-hidden="true" />
          <span>{t(actionErrorKey)}</span>
          <button
            type="button"
            className="nara-bg-btn-quiet nara-bg-btn-xs"
            onClick={clearActionError}
          >
            ×
          </button>
        </div>
      )}

      <BotGroupComposer
        ref={composerRef}
        group={group}
        executorId={activeDeviceId}
        hostOnline={hostOnline}
        sendMode={sendMode}
        quoteTarget={quoteTarget}
        selectionQuotes={selectionQuotes}
        onSelectionQuotesChange={updateSelectionQuotes}
        busyAction={busyAction}
        onClearQuote={() =>
          setQuoteState((cur) => (cur?.groupId === groupId ? null : cur))
        }
        onRestoreQuote={(msg) => setQuoteState({ groupId, message: msg })}
        onSend={(params) => {
          setInitialReadSeq(null);
          return sendMessage(params);
        }}
        onStop={() => void stopRound()}
      />

      <SelectionToolbar
        rootRef={scrollRef}
        scopeKey={groupId}
        active={allowMarkRead && !lightboxTarget && !filePreviewTarget}
        canReply={canExecute && group?.conversationKind !== 'direct'}
        canReplyTo={canQuoteSelection}
        replyLabelKey="botGroup.quote.addSelection"
        onReply={handleAddSelection}
        onCopied={handleSelectionCopied}
      />

      <ImageLightbox target={lightboxTarget} onClose={() => setLightboxTarget(null)} />
      {filePreviewTarget && activeDeviceId && (
        <FilePreviewModal
          target={filePreviewTarget}
          mediaContext={{ executorId: activeDeviceId, executorOnline: hostOnline }}
          onClose={() => setFilePreviewTarget(null)}
        />
      )}
    </div>
  );
}
