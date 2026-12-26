import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, ArrowDown } from 'lucide-react';
import {
  canPostNewBotGroupTopic,
  type BotGroupMemberView,
  type BotGroupMessageView,
  type BotGroupRemoteChatData,
} from '@cindy/maker-shared/botGroupChat';
import {
  BOT_GROUP_BOT_BROADCAST_LABELS,
  BOT_GROUP_BROADCAST_MENTION_LABELS,
  resolveBotGroupMentions,
} from '@cindy/maker-shared/botGroupMentions';
import {
  BOT_GROUP_JOIN_SUMMARY_NAMES,
  botGroupRichAnswerMentions,
  canMentionAllInBotGroup,
  canMentionBotGroupMember,
  chatGroupHumanDisplayName,
  chatGroupMentionRoster,
  collapseBotGroupMemberJoined,
  hasUnreadBotGroupMessages,
  isBotGroupMemberJoinedNotice,
  type BotGroupUnreadBoundary,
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
  botGroupReadStore,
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
import { botGroupNoticeText } from './botGroupNoticeText';
import { BotGroupPlanFollowUpRow } from './BotGroupPlanCard';
import {
  dismissBotGroupUnread,
  resolveBotGroupUnreadBoundary,
  resolveBotGroupUnreadEntry,
  type BotGroupDismissedUnread,
} from './botGroupUnreadEntry';

const FilePreviewModal = lazyView(
  () => import('../FilePreviewModal'),
  (mod) => mod.FilePreviewModal,
);

const NEAR_BOTTOM_PX = 72;
const MARK_READ_DEBOUNCE_MS = 300;
const AUTO_SCROLL_IDLE_MS = 160;
const LOCATE_FLASH_MS = 1_400;
const UNREAD_CONTEXT_PX = 48;

interface UnreadEntry {
  groupId: string;
  verified: boolean;
  boundary: BotGroupUnreadBoundary | null;
}

interface GroupVisit {
  placed: 'none' | 'cached' | 'verified';
  settled: boolean;
  moved: boolean;
  holdId: string | null;
  read: boolean;
  placedTop: number;
  autoScroll: { target: number; last: number } | null;
  dismissed?: BotGroupDismissedUnread;
  sendIds: ReadonlySet<string>;
  cachedIds: ReadonlySet<string>;
}

const newVisit = (): GroupVisit => ({
  placed: 'none',
  settled: false,
  moved: false,
  holdId: null,
  read: false,
  placedTop: 0,
  autoScroll: null,
  sendIds: new Set(),
  cachedIds: new Set(),
});

type TimelineBlock =
  | { kind: 'date'; key: string; label: string }
  | { kind: 'unread'; key: string; messageId: string }
  | { kind: 'joined'; key: string; names: readonly string[]; fallbackMessage?: BotGroupMessageView }
  | { kind: 'message'; key: string; message: BotGroupMessageView; continued: boolean };

function findMessageRow(container: HTMLElement, messageId: string): HTMLElement | null {
  const escaped =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(messageId)
      : messageId.replace(/"/g, '\\"');
  return container.querySelector<HTMLElement>(`[data-bot-group-msg-id="${escaped}"]`);
}

const WRITTEN_MENTION_RE = /(?:^|[^\w.+-])@(?![\w.-]+\/)\S/;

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
    verified,
    hostReadAt,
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
    accountScope: string | null;
    groupId: string;
    message: BotGroupMessageView;
  } | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [lightboxTarget, setLightboxTarget] = useState<LightboxImageTarget | null>(null);
  const [filePreviewTarget, setFilePreviewTarget] = useState<FilePreviewTarget | null>(null);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const [unreadEntry, setUnreadEntry] = useState<UnreadEntry | null>(null);
  const quoteTarget =
    quoteState?.accountScope === accountScope && quoteState.groupId === groupId
      ? quoteState.message
      : null;
  const { quotes: selectionQuotes, update: updateSelectionQuotes } = useGroupSelectionQuotes(
    accountScope ?? '',
    groupId,
  );

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const columnRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<BotGroupComposerHandle | null>(null);
  const accountScopeRef = useRef(accountScope);
  accountScopeRef.current = accountScope;
  const groupIdRef = useRef(groupId);
  groupIdRef.current = groupId;
  const isNearBottomRef = useRef(true);
  const visitRef = useRef<GroupVisit>(newVisit());
  const unreadDividerRef = useRef<HTMLDivElement | null>(null);
  const markReadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTailKeyRef = useRef<string>('');
  const tailScrollRef = useRef(false);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearAutoScrollTimer = useCallback(() => {
    if (autoScrollTimerRef.current !== null) {
      clearTimeout(autoScrollTimerRef.current);
      autoScrollTimerRef.current = null;
    }
  }, []);

  useLayoutEffect(() => {
    clearAutoScrollTimer();
    setQuoteState(null);
    setHighlightedId(null);
    setLightboxTarget(null);
    setFilePreviewTarget(null);
    setShowJumpLatest(false);
    setUnreadEntry(null);
    isNearBottomRef.current = true;
    visitRef.current = newVisit();
    lastTailKeyRef.current = '';
    tailScrollRef.current = false;
    return () => {
      clearAutoScrollTimer();
      if (markReadTimerRef.current !== null) clearTimeout(markReadTimerRef.current);
      markReadTimerRef.current = null;
    };
  }, [accountScope, groupId, clearAutoScrollTimer]);

  const listReadAt = unifiedGroup?.item.display.lastReadAt;
  const listReadAtRef = useRef(listReadAt);
  listReadAtRef.current = listReadAt;

  useLayoutEffect(() => {
    if (!group || group.id !== groupId) return;
    setUnreadEntry((prev) => {
      const rolledOff =
        visitRef.current.holdId !== null &&
        !hasUnreadBotGroupMessages(group.messages, prev?.boundary);
      if (prev?.verified && !rolledOff && (prev.boundary || !group.serverBacked)) return prev;
      const boundary = resolveBotGroupUnreadBoundary({
        group,
        hostReadAt: hostReadAt ?? listReadAtRef.current,
        localRead: botGroupReadStore.get(accountScope ?? '')[groupId],
        dismissed: visitRef.current.dismissed,
      });
      if (prev?.verified && !boundary) return prev;
      return { groupId, verified: verified || prev?.verified === true, boundary };
    });
  }, [accountScope, group, groupId, hostReadAt, verified]);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current);
    };
  }, []);

  const syncNearBottomRef = useRef<() => void>(() => undefined);

  const finishAutoScroll = useCallback(() => {
    clearAutoScrollTimer();
    const el = scrollRef.current;
    const visit = visitRef.current;
    if (!el || !visit.autoScroll) return;
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const target = Math.min(visit.autoScroll.target, maxTop);
    const top = el.scrollTop;
    visit.autoScroll = null;
    visit.placedTop = top;
    if (Math.abs(top - target) > 1) {
      visit.moved = true;
      visit.holdId = null;
    }
    syncNearBottomRef.current();
  }, [clearAutoScrollTimer]);

  const scheduleAutoScrollSettle = useCallback(() => {
    clearAutoScrollTimer();
    autoScrollTimerRef.current = setTimeout(() => {
      autoScrollTimerRef.current = null;
      finishAutoScroll();
    }, AUTO_SCROLL_IDLE_MS);
  }, [clearAutoScrollTimer, finishAutoScroll]);

  const scrollToBottom = useCallback(
    (instant: boolean) => {
      const el = scrollRef.current;
      if (!el) return;
      const reduced =
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      const smooth = !instant && !reduced;
      const fromTop = el.scrollTop;
      el.scrollTo({
        top: el.scrollHeight,
        behavior: smooth ? 'smooth' : 'auto',
      });
      const visit = visitRef.current;
      visit.holdId = null;
      const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
      if (smooth && Math.abs(el.scrollTop - targetTop) > 1) {
        visit.autoScroll = { target: targetTop, last: fromTop };
        visit.placedTop = fromTop;
        scheduleAutoScrollSettle();
      } else {
        clearAutoScrollTimer();
        visit.autoScroll = null;
        visit.placedTop = el.scrollTop;
      }
      isNearBottomRef.current = true;
      setShowJumpLatest(false);
    },
    [clearAutoScrollTimer, scheduleAutoScrollSettle],
  );

  const readNearBottom = useCallback((el: HTMLElement): boolean => {
    const near = el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX;
    isNearBottomRef.current = near;
    setShowJumpLatest(!near);
    return near;
  }, []);

  const placeAtUnread = useCallback(() => {
    const el = scrollRef.current;
    const visit = visitRef.current;
    if (!el || visit.holdId === null) return;
    clearAutoScrollTimer();
    visit.autoScroll = null;
    const divider = unreadDividerRef.current;
    const target =
      divider?.dataset.unreadBefore === visit.holdId ? divider : findMessageRow(el, visit.holdId);
    if (target) {
      el.scrollTop +=
        target.getBoundingClientRect().top - el.getBoundingClientRect().top - UNREAD_CONTEXT_PX;
      visit.placedTop = el.scrollTop;
    }
    readNearBottom(el);
  }, [clearAutoScrollTimer, readNearBottom]);

  const visibleMessages = useMemo(
    () => (group ? group.messages.filter((m) => !m.threadRootId) : []),
    [group],
  );

  const activeEntry =
    unreadEntry?.groupId === groupId && group?.id === groupId ? unreadEntry : null;
  const { landingId, dividerId } = useMemo(
    () =>
      resolveBotGroupUnreadEntry(
        visibleMessages,
        activeEntry?.boundary ?? null,
        group?.hasMoreBefore === true,
      ),
    [visibleMessages, activeEntry, group?.hasMoreBefore],
  );

  const latestTailKey = useMemo(() => {
    const lastMsg = visibleMessages.at(-1);
    const lastPending = pendingSends.at(-1);
    const failedKey = failedSends.map(({ entry }) => `${entry.clientId}@${entry.createdAt}`).join();
    return `${lastMsg?.id ?? ''}:${lastMsg?.sequence ?? ''}:${lastPending?.clientId ?? ''}:${failedKey}`;
  }, [visibleMessages, pendingSends, failedSends]);

  useLayoutEffect(() => {
    if (!group || !activeEntry) return;
    const visit = visitRef.current;
    const scrollToEnd = (instant: boolean) =>
      requestAnimationFrame(() => {
        if (visitRef.current === visit && visit.holdId === null) scrollToBottom(instant);
      });
    const sent = pendingSends.some(({ clientId }) => !visit.sendIds.has(clientId));
    visit.sendIds = new Set(pendingSends.map(({ clientId }) => clientId));
    const stage = activeEntry.verified ? 'verified' : 'cached';
    if (visit.placed !== stage) {
      const first = visit.placed === 'none';
      visit.placed = stage;
      if (stage === 'cached') visit.cachedIds = new Set(visibleMessages.map(({ id }) => id));
      const lastSeen = visibleMessages.findLastIndex(({ id }) => visit.cachedIds.has(id));
      const passed =
        visit.moved &&
        landingId !== null &&
        lastSeen >= visibleMessages.findIndex(({ id }) => id === landingId);
      const unseenId = passed
        ? resolveBotGroupUnreadEntry(visibleMessages.slice(lastSeen + 1), activeEntry.boundary, true)
            .landingId
        : landingId;
      if (
        !visit.settled &&
        (first || !visit.moved || (unseenId !== null && isNearBottomRef.current))
      ) {
        lastTailKeyRef.current = latestTailKey;
        visit.holdId = unseenId;
        if (unseenId === null) {
          isNearBottomRef.current = true;
          scrollToEnd(true);
        } else {
          placeAtUnread();
        }
        return;
      }
    }
    if (latestTailKey !== lastTailKeyRef.current) {
      lastTailKeyRef.current = latestTailKey;
      if (sent || (isNearBottomRef.current && (visit.holdId === null || visit.read))) {
        visit.holdId = null;
        tailScrollRef.current = true;
        scrollToEnd(false);
      } else {
        setShowJumpLatest(true);
      }
    }
    if (visit.holdId !== null) {
      if (landingId !== null && !visibleMessages.some(({ id }) => id === visit.holdId)) {
        visit.holdId = landingId;
      }
      placeAtUnread();
    }
  }, [
    activeEntry,
    group,
    landingId,
    latestTailKey,
    pendingSends,
    placeAtUnread,
    scrollToBottom,
    visibleMessages,
  ]);

  const canMarkRead =
    Boolean(activeEntry?.verified) && allowMarkRead && documentVisible && hostOnline;
  const reportRead = () => {
    const el = scrollRef.current;
    if (!group || !canMarkRead || !isNearBottomRef.current || !el) return;
    const row = [...el.querySelectorAll<HTMLElement>('[data-bot-group-msg-id]')].at(-1);
    if (row && row.getBoundingClientRect().bottom > el.getBoundingClientRect().bottom + 1) return;
    visitRef.current.read = true;
    void markRead(group);
  };
  const reportReadRef = useRef(reportRead);
  reportReadRef.current = reportRead;
  const queueRead = useCallback(() => {
    if (markReadTimerRef.current !== null) clearTimeout(markReadTimerRef.current);
    markReadTimerRef.current = setTimeout(() => {
      markReadTimerRef.current = null;
      reportReadRef.current();
    }, MARK_READ_DEBOUNCE_MS);
  }, []);

  useEffect(() => {
    if (!group || !canMarkRead || !isNearBottomRef.current) return undefined;
    queueRead();
    return () => {
      if (markReadTimerRef.current !== null) clearTimeout(markReadTimerRef.current);
      markReadTimerRef.current = null;
    };
  }, [group, latestTailKey, canMarkRead, markRead, queueRead]);

  const syncNearBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (!readNearBottom(el)) return;
    if (visitRef.current.holdId !== null) queueRead();
    else reportReadRef.current();
  }, [queueRead, readNearBottom]);
  syncNearBottomRef.current = syncNearBottom;

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const visit = visitRef.current;
    const top = el.scrollTop;
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    if (visit.autoScroll) {
      const target = Math.min(visit.autoScroll.target, maxTop);
      const { last } = visit.autoScroll;
      if (Math.abs(top - target) <= 1) {
        clearAutoScrollTimer();
        visit.autoScroll = null;
        visit.placedTop = top;
      } else if (
        target >= last
          ? top >= last - 1 && top <= target + 1
          : top <= last + 1 && top >= target - 1
      ) {
        visit.autoScroll.last = top;
        visit.placedTop = top;
        scheduleAutoScrollSettle();
        if (el.scrollHeight - top - el.clientHeight <= NEAR_BOTTOM_PX) {
          syncNearBottom();
        }
        return;
      } else {
        clearAutoScrollTimer();
        visit.autoScroll = null;
      }
    }
    const expectedTop = Math.min(visit.placedTop, maxTop);
    if (Math.abs(top - expectedTop) > 1) {
      visit.moved = true;
      visit.holdId = null;
    } else if (visit.placedTop > maxTop) {
      visit.placedTop = top;
    }
    syncNearBottom();
  }, [clearAutoScrollTimer, scheduleAutoScrollSettle, syncNearBottom]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    el.addEventListener('scrollend', finishAutoScroll);
    return () => el.removeEventListener('scrollend', finishAutoScroll);
  }, [finishAutoScroll]);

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
      const held = visitRef.current.holdId !== null;
      if (held) placeAtUnread();
      if (grew && isNearBottomRef.current && !held) {
        scrollToBottom(!smooth);
      } else {
        const el = scrollRef.current;
        if (el && !held && !grew) {
          const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
          if (visitRef.current.placedTop > maxTop) {
            visitRef.current.placedTop = maxTop;
          }
        }
        syncNearBottomRef.current();
      }
    });
    observer.observe(column);
    return () => observer.disconnect();
  }, [accountScope, groupId, placeAtUnread, scrollToBottom]);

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
      labels.add(chatGroupHumanDisplayName(member));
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

  const eligibleMentionIds = useMemo(() => {
    if (!group) return new Set<string>();
    const assistantEnabled = group.assistantEnabled !== false;
    const direct = group.conversationKind === 'direct';
    return new Set(
      mentionRoster
        .filter((member) => canMentionBotGroupMember(member, { assistantEnabled, direct }))
        .map((member) => member.botId),
    );
  }, [group, mentionRoster]);

  const sendAtEnd = useCallback(
    (params: Parameters<typeof sendMessage>[0]): boolean => {
      const saved = sendMessage(params);
      if (!saved) return false;
      const visit = visitRef.current;
      visit.settled = true;
      visit.holdId = null;
      visit.dismissed = dismissBotGroupUnread(visibleMessages);
      setUnreadEntry((prev) => prev && { ...prev, boundary: null });
      return true;
    },
    [sendMessage, visibleMessages],
  );

  const handleRichAnswerSend = useCallback(
    async (text: string, source: RichAnswerAuthor): Promise<boolean> => {
      if (!canExecute || !group) return false;
      const allowAll = canMentionAllInBotGroup(group);
      const allowAllBots =
        group.supportsMentionAudiences === true && group.allowMentionAllBots === true;
      const resolved = resolveBotGroupMentions(text, {
        members: mentionRoster,
        allLabels: allowAll
          ? [...BOT_GROUP_BROADCAST_MENTION_LABELS, t('botGroup.composer.everyone')]
          : [],
        allBotLabels: allowAllBots
          ? [...BOT_GROUP_BOT_BROADCAST_LABELS, t('botGroup.composer.allBuddies')]
          : [],
      });
      const named = {
        ...resolved,
        botIds: resolved.botIds.filter((id) => eligibleMentionIds.has(id)),
      };
      const namesSomeone =
        resolved.all ||
        resolved.allBots ||
        resolved.botIds.length > 0 ||
        WRITTEN_MENTION_RE.test(text);
      const mentions = namesSomeone
        ? named
        : botGroupRichAnswerMentions({
            direct: group.conversationKind === 'direct',
            assistantEnabled: group.assistantEnabled !== false,
            ...source,
            members: mentionRoster,
          });
      return sendAtEnd({ text, mentions });
    },
    [canExecute, group, mentionRoster, eligibleMentionIds, sendAtEnd, t],
  );

  const answerScope = `${accountScope ?? 'anon'}:bot-group:${groupId}`;

  const handleJumpToMessage = useCallback(
    (messageId: string) => {
      const container = scrollRef.current;
      if (!container) return;
      const target = findMessageRow(container, messageId);
      if (!target) return;
      clearAutoScrollTimer();
      visitRef.current.settled = true;
      visitRef.current.holdId = null;
      visitRef.current.autoScroll = null;
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setHighlightedId(messageId);
      if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current);
      flashTimerRef.current = setTimeout(() => setHighlightedId(null), LOCATE_FLASH_MS);
    },
    [clearAutoScrollTimer],
  );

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

    const failed = [...failedSends].sort((a, b) => a.placedAfter - b.placedAfter);
    const ordered: BotGroupMessageView[] = [];
    for (const msg of visibleMessages) {
      while (failed[0] && failed[0].placedAfter < msg.sequence) ordered.push(failed.shift()!.message);
      ordered.push(msg);
    }
    ordered.push(...failed.map(({ message }) => message));

    const { messages: collapsedMessages, joinedNamesByMessageId } = collapseBotGroupMemberJoined([
      ...ordered,
      ...pendingSends.map((send) => send.message),
    ]);

    for (const msg of collapsedMessages) {
      if (isBotGroupMemberJoinedNotice(msg)) {
        const collapsedNames = joinedNamesByMessageId.get(msg.id);
        const singleName = msg.authorName.trim();
        const names = collapsedNames ?? (singleName ? [singleName] : []);
        blocks.push({
          kind: 'joined',
          key: `joined:${msg.id}`,
          names,
          ...(names.length === 0 ? { fallbackMessage: msg } : {}),
        });
        prevMsg = null;
        continue;
      }

      if (prevDateTs === null || !isSameBotTimelineDay(prevDateTs, msg.createdAt)) {
        blocks.push({
          kind: 'date',
          key: `date:${msg.id}`,
          label: formatBotTimelineDate(msg.createdAt, locale, now),
        });
        prevDateTs = msg.createdAt;
        prevMsg = null;
      }

      if (msg.id === dividerId) {
        blocks.push({ kind: 'unread', key: `unread:${msg.id}`, messageId: msg.id });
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
    return blocks;
  }, [group, visibleMessages, locale, dividerId, pendingSends, failedSends, messageKeys]);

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
          if (
            !local ||
            !composerRef.current ||
            accountScopeRef.current !== accountScope ||
            groupIdRef.current !== groupId
          ) {
            return;
          }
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
                    <div
                      key={block.key}
                      ref={unreadDividerRef}
                      data-unread-before={block.messageId}
                      className="nara-bg-unread-divider"
                    >
                      <span className="nara-bg-unread-divider-line" />
                      <span className="nara-bg-unread-divider-label">
                        {t('botGroup.timeline.newMessages')}
                      </span>
                      <span className="nara-bg-unread-divider-line" />
                    </div>
                  );
                }
                if (block.kind === 'joined') {
                  const shown = block.names.slice(0, BOT_GROUP_JOIN_SUMMARY_NAMES).join(', ');
                  const extra = block.names.length - BOT_GROUP_JOIN_SUMMARY_NAMES;
                  const label =
                    block.names.length > 0
                      ? extra > 0
                        ? t('botGroup.timeline.joinedMore', { names: shown, count: extra })
                        : t('botGroup.timeline.joined', { names: shown })
                      : botGroupNoticeText(block.fallbackMessage!, group.members, t);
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
                        setQuoteState({ accountScope, groupId, message: msg });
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
            onClick={() => {
              visitRef.current.settled = true;
              scrollToBottom(false);
            }}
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
        accountScope={accountScope}
        groupId={groupId}
        group={group}
        executorId={activeDeviceId}
        hostOnline={hostOnline}
        sendMode={sendMode}
        quoteTarget={quoteTarget}
        selectionQuotes={selectionQuotes}
        onSelectionQuotesChange={updateSelectionQuotes}
        busyAction={busyAction}
        onClearQuote={() =>
          setQuoteState((cur) =>
            cur?.accountScope === accountScope && cur.groupId === groupId ? null : cur,
          )
        }
        onRestoreQuote={(msg) => setQuoteState({ accountScope, groupId, message: msg })}
        onSend={sendAtEnd}
        onStop={() => void stopRound()}
      />

      <SelectionToolbar
        rootRef={scrollRef}
        scopeKey={`${accountScope ?? ''}:${groupId}`}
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
