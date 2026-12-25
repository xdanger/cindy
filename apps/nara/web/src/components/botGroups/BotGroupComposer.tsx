import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  Fragment,
  forwardRef,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import {
  ArrowUp,
  AtSign,
  FileText,
  Paperclip,
  Reply,
  Square,
  Users,
  X,
} from 'lucide-react';
import {
  BOT_GROUP_ATTACHMENTS_MAX,
  BOT_GROUP_MESSAGE_MAX_CHARS,
  activeBotGroupSlowmodeSeconds,
  botGroupOwnWords,
  canPostNewBotGroupTopic,
  computeBotGroupSlowmodeCooldownMs,
  formatBotGroupSelectionQuotes,
  parseBotGroupSelectionQuotes,
  type BotGroupMemberView,
  type BotGroupMention,
  type BotGroupMessageView,
  type BotGroupRemoteChatData,
} from '@cindy/maker-shared/botGroupChat';
import {
  BOT_GROUP_BOT_BROADCAST_LABELS,
  BOT_GROUP_BROADCAST_MENTION_LABELS,
  findBotGroupMentionQuery,
  insertBotGroupMemberMention,
  insertBotGroupMention,
  resolveBotGroupMentions,
  retainBotGroupTrackedMentions,
  type BotGroupTrackedMention,
} from '@cindy/maker-shared/botGroupMentions';
import {
  botGroupMentionOptions,
  canMentionAllInBotGroup,
  canMentionBotGroupMember,
  chatGroupHumanDisplayName,
  chatGroupMentionRoster,
  collectBotGroupMentionContextIds,
  sortBotGroupMentionCandidates,
  type BotGroupMentionOption,
} from '@cindy/maker-shared/botGroupPresentation';
import type { NaraSerializedAttachment } from '../../attachments';
import { api } from '../../api';
import {
  preloadBotGroupMentionSearch,
  useBotGroupMentionSearch,
} from '../../botGroupMentionSearch';
import { useI18n } from '../../i18n';
import { isImeComposing } from '../../ime';
import type { ComposerSendMode } from '../../shortcuts';
import type { StashedDraftAttachment } from '../../composerState';
import type { OutboxEntry } from '../../outbox';
import type { GroupSelectionQuotes, UpdateGroupSelectionQuotes } from '../../groupSelectionQuotes';
import type {
  SendBotGroupMessageParams,
} from '../../useBotGroupChat';
import { assistantPlainText } from '../AssistantBody';
import { BotGroupListAvatar, BotGroupListName } from './BotGroupListMember';
import { canStopBotGroupRound } from './BotGroupLiveStrip';
import { BotGroupSelectionQuoteChips } from './BotGroupSelectionQuotes';

export interface BotGroupComposerHandle {
  insertMemberMention: (member: BotGroupMemberView) => void;
  focus: () => void;
  restore: (entry: OutboxEntry, files: readonly StashedDraftAttachment[]) => void;
  addFiles: (groupId: string, files: readonly File[]) => void;
  hasRoomFor: (fileCount: number) => boolean;
}

interface DraftAttachmentItem {
  localId: string;
  file: File | null;
  fileName: string;
  deviceId: string;
  previewUrl: string | null;
  uploading: boolean;
  uploaded: NaraSerializedAttachment | null;
  failed: boolean;
  protectedUpload?: boolean;
}

const MENTION_HINT_KEYS = {
  assistant: 'botGroup.role.assistant',
  ownBuddy: 'botGroup.role.ownBuddy',
  buddy: 'botGroup.role.buddy',
  owner: 'botGroup.role.creator',
  admin: 'botGroup.role.admin',
  thread: 'botGroup.composer.recent',
  recent: 'botGroup.composer.recent',
} as const;

function mentionOptionKey(option: BotGroupMentionOption): string {
  return option.kind === 'member' ? `m:${option.member.botId}` : `b:${option.kind}`;
}

function defaultMentionIndex(options: readonly BotGroupMentionOption[], query: string): number {
  const normalize = (label: string) => label.normalize('NFKC').trim().toLowerCase();
  const needle = normalize(query);
  if (!needle) return 0;
  const exact = options.filter((option) => normalize(option.label) === needle);
  return exact.length === 1 ? options.indexOf(exact[0]!) : 0;
}

export const BotGroupComposer = forwardRef<
  BotGroupComposerHandle,
  {
    accountScope: string | null;
    groupId: string;
    group: BotGroupRemoteChatData | null;
    executorId: string | null;
    hostOnline: boolean;
    sendMode: ComposerSendMode;
    quoteTarget: BotGroupMessageView | null;
    selectionQuotes: GroupSelectionQuotes;
    busyAction: string | null;
    onClearQuote: () => void;
    onRestoreQuote: (quote: BotGroupMessageView) => void;
    onSelectionQuotesChange: UpdateGroupSelectionQuotes;
    onSend: (params: SendBotGroupMessageParams) => boolean;
    onStop: () => void;
  }
>(function BotGroupComposer(
  {
    accountScope,
    groupId: targetGroupId,
    group,
    executorId,
    hostOnline,
    sendMode,
    quoteTarget,
    selectionQuotes,
    busyAction,
    onClearQuote,
    onRestoreQuote,
    onSelectionQuotesChange,
    onSend,
    onStop,
  },
  ref,
) {
  const { t } = useI18n();
  const [text, setText] = useState('');
  const [caret, setCaret] = useState(0);
  const [trackedMentions, setTrackedMentions] = useState<BotGroupTrackedMention[]>([]);
  const [mentionDismissedAt, setMentionDismissedAt] = useState<number | null>(null);
  const [mentionHighlight, setMentionHighlight] = useState<{
    at: string;
    key: string;
    byPointer: boolean;
  } | null>(null);
  const [attachments, setAttachments] = useState<DraftAttachmentItem[]>([]);
  const [roomNeeded, setRoomNeeded] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [lastSelfSendByGroup, setLastSelfSendByGroup] = useState<Record<string, number>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mentionListRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const attachmentsRef = useRef<DraftAttachmentItem[]>(attachments);
  attachmentsRef.current = attachments;
  const uploadAbortsRef = useRef<Map<string, AbortController>>(new Map());
  const liveDraftIdsRef = useRef<Set<string>>(new Set());
  const uploadsRef = useRef<Map<string, Promise<NaraSerializedAttachment>>>(new Map());
  const handedOffRef = useRef<Set<string>>(new Set());
  const textRef = useRef(text);
  textRef.current = text;
  const caretRef = useRef(caret);
  caretRef.current = caret;
  const trackedMentionsRef = useRef(trackedMentions);
  trackedMentionsRef.current = trackedMentions;
  const selectionRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
  const pendingSelectionRef = useRef<{ start: number; end: number } | null>(null);

  const scopeKey = accountScope ?? '';
  const groupId = targetGroupId || group?.id || '';
  const activeGroupIdRef = useRef(groupId);
  activeGroupIdRef.current = groupId;

  const disposeAttachmentItems = useCallback((items: readonly DraftAttachmentItem[], discardRemote: boolean) => {
    for (const item of items) {
      liveDraftIdsRef.current.delete(item.localId);
      const ac = uploadAbortsRef.current.get(item.localId);
      if (ac) {
        uploadAbortsRef.current.delete(item.localId);
        ac.abort();
      }
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      if (discardRemote && item.uploaded && !item.protectedUpload) {
        void api.discardUploadedAttachment(item.uploaded).catch(() => undefined);
      }
    }
  }, []);

  useEffect(() => {
    textRef.current = '';
    caretRef.current = 0;
    trackedMentionsRef.current = [];
    selectionRef.current = { start: 0, end: 0 };
    pendingSelectionRef.current = null;
    setTrackedMentions([]);
    setMentionDismissedAt(null);
    setMentionHighlight(null);
    setRoomNeeded(0);
    setText('');
    setCaret(0);
    setAttachments((prev) => {
      disposeAttachmentItems(prev, true);
      return [];
    });
  }, [scopeKey, groupId, disposeAttachmentItems]);

  useEffect(() => {
    setLastSelfSendByGroup({});
  }, [scopeKey]);

  useEffect(() => {
    return () => {
      disposeAttachmentItems(attachmentsRef.current, true);
    };
  }, [disposeAttachmentItems]);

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

  const readOnlyReason = useMemo(() => {
    if (!group) return hostOnline ? null : t('botGroup.state.offline');
    if (group.dissolvedAt) return t('botGroup.state.dissolved');
    if (group.archived) return t('botGroup.state.archived');
    if (group.supportsGroupExecution === false) return t('botGroup.state.readOnly');
    if (!canPostTopic) return t('botGroup.state.topicManagersOnly');
    return null;
  }, [group, hostOnline, canPostTopic, t]);

  const canSend = Boolean(group && !readOnlyReason);
  const canAttach = Boolean(canSend && group?.supportsAttachments === true && executorId);
  const canRetainAttachments = Boolean(
    group &&
      !group.dissolvedAt &&
      !group.archived &&
      group.supportsGroupExecution !== false &&
      group.supportsAttachments === true &&
      executorId,
  );
  const canStopRound = Boolean(canSend && hostOnline && group && canStopBotGroupRound(group));

  useEffect(() => {
    const canRetain = (item: DraftAttachmentItem) =>
      canRetainAttachments &&
      (item.deviceId === executorId || (!item.uploaded && !item.uploading && item.file !== null));
    setAttachments((prev) => {
      if (prev.length === 0) return prev;
      const incompatible = prev.filter(
        (item) => !canRetain(item),
      );
      if (incompatible.length === 0) return prev;
      disposeAttachmentItems(incompatible, true);
      return prev.filter(canRetain);
    });
  }, [canRetainAttachments, executorId, disposeAttachmentItems]);

  const mentionRoster = useMemo(() => {
    if (!group) return [];
    const assistantEnabled = group.assistantEnabled !== false;
    const direct = group.conversationKind === 'direct';
    const roster = chatGroupMentionRoster(
      group.members,
      direct ? 'direct' : undefined,
      assistantEnabled,
    );
    return sortBotGroupMentionCandidates(
      roster.filter((m) => canMentionBotGroupMember(m, { assistantEnabled, direct })),
    );
  }, [group]);

  const allowAll = useMemo(() => (group ? canMentionAllInBotGroup(group) : false), [group]);
  const allowAllBots = Boolean(
    group && group.supportsMentionAudiences === true && group.allowMentionAllBots === true,
  );

  const allLabels = useMemo(
    () =>
      allowAll
        ? [...new Set([...BOT_GROUP_BROADCAST_MENTION_LABELS, t('botGroup.composer.everyone')])]
        : [],
    [allowAll, t],
  );
  const allBotLabels = useMemo(
    () =>
      allowAllBots
        ? [...new Set([...BOT_GROUP_BOT_BROADCAST_LABELS, t('botGroup.composer.allBuddies')])]
        : [],
    [allowAllBots, t],
  );

  const mentionNames = useMemo(
    () =>
      mentionRoster.flatMap((member) => [
        member,
        ...[member.displayName, member.ownerName].flatMap((name) => (name ? [{ name }] : [])),
      ]),
    [mentionRoster],
  );
  const mentionQuery = useMemo(() => {
    if (!canSend || !group) return null;
    const found = findBotGroupMentionQuery(text, caret, mentionNames);
    if (!found) return null;
    if (mentionDismissedAt === found.start) return null;
    if (
      trackedMentions.some(
        (pick) => pick.start === found.start && pick.label.trim() === found.query,
      )
    ) {
      return null;
    }
    return found;
  }, [canSend, group, text, caret, mentionNames, mentionDismissedAt, trackedMentions]);

  const mentionContextIds = useMemo(
    () =>
      group
        ? collectBotGroupMentionContextIds(mentionRoster, {
            mode: 'group',
            messages: group.messages,
            quoteAuthorBotId: quoteTarget?.authorBotId,
            quoteMessageId: quoteTarget?.id,
            quoteAuthorName: quoteTarget?.authorName,
            activeSpeakerIds: group.round.speakers
              .filter((speaker) => !speaker.threadRootId)
              .map((speaker) => speaker.botId),
            topicText: [group.name, group.topic].filter(Boolean).join(' '),
          })
        : [],
    [group, mentionRoster, quoteTarget],
  );
  const searchMentions = useBotGroupMentionSearch(
    mentionRoster,
    mentionContextIds,
    mentionQuery !== null,
  );

  const mentionOptions = useMemo(() => {
    if (!mentionQuery || !group) return [];
    const matches = searchMentions(mentionQuery.query);
    return botGroupMentionOptions(matches, mentionQuery.query, {
      ...(allowAll ? { all: t('botGroup.composer.everyone') } : {}),
      ...(allowAllBots ? { allBots: t('botGroup.composer.allBuddies') } : {}),
    }, { mode: 'group', contextIds: mentionContextIds });
  }, [mentionQuery, group, searchMentions, mentionContextIds, allowAll, allowAllBots, t]);

  const mentionAt = mentionQuery ? `${mentionQuery.start}:${mentionQuery.query}` : '';
  const matchingHighlight =
    mentionAt && mentionHighlight?.at === mentionAt ? mentionHighlight : null;
  const highlightedIndex = matchingHighlight
    ? mentionOptions.findIndex((option) => mentionOptionKey(option) === matchingHighlight.key)
    : -1;
  const mentionIndex =
    highlightedIndex >= 0
      ? highlightedIndex
      : defaultMentionIndex(mentionOptions, mentionQuery?.query ?? '');
  const activeOption = mentionOptions[mentionIndex] ?? null;
  const activeMentionKey = activeOption ? mentionOptionKey(activeOption) : '';
  const mentionHighlightedByPointer =
    highlightedIndex >= 0 && Boolean(matchingHighlight?.byPointer);
  const highlightMention = (option: BotGroupMentionOption, byPointer: boolean) =>
    setMentionHighlight({ at: mentionAt, key: mentionOptionKey(option), byPointer });

  if (!mentionAt || !activeMentionKey) {
    if (mentionHighlight !== null) setMentionHighlight(null);
  } else if (highlightedIndex < 0) {
    setMentionHighlight({ at: mentionAt, key: activeMentionKey, byPointer: false });
  }

  useLayoutEffect(() => {
    const list = mentionListRef.current;
    if (!list || !mentionAt || !activeMentionKey || mentionHighlightedByPointer) return;
    if (mentionIndex === 0) list.scrollTop = 0;
    else list.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [mentionAt, mentionIndex, activeMentionKey, mentionHighlightedByPointer]);

  const slowmodeSeconds = useMemo(
    () =>
      group
        ? activeBotGroupSlowmodeSeconds({
            supportsSlowmode: group.supportsSlowmode,
            chatMode: group.chatMode,
            slowmodeSeconds: group.slowmodeSeconds,
            topicPostSlowmodeSeconds: group.topicPostSlowmodeSeconds,
            viewerRole: selfMember?.role,
            viewerActorKind: selfMember?.actorKind ?? 'human',
          })
        : 0,
    [group, selfMember],
  );

  const sendThrottleKey = groupId ? `${scopeKey}\0${groupId}` : '';

  const latestSelfMessageAt = useMemo(() => {
    const localSentAt = sendThrottleKey ? (lastSelfSendByGroup[sendThrottleKey] ?? 0) : 0;
    if (!group) return localSentAt;
    let latest = localSentAt;
    for (let i = group.messages.length - 1; i >= 0; i -= 1) {
      const m = group.messages[i]!;
      if (m.authorKind === 'user' && m.isSelf !== false && !m.deleted) {
        latest = Math.max(latest, m.createdAt);
        break;
      }
    }
    return latest;
  }, [group, sendThrottleKey, lastSelfSendByGroup]);

  const cooldownMs =
    slowmodeSeconds > 0 && latestSelfMessageAt > 0
      ? computeBotGroupSlowmodeCooldownMs({
          intervalSeconds: slowmodeSeconds,
          lastSentAt: latestSelfMessageAt,
          now: nowMs,
        })
      : 0;
  const cooldownSeconds = cooldownMs > 0 ? Math.ceil(cooldownMs / 1000) : 0;

  useEffect(() => {
    if (cooldownMs <= 0) return undefined;
    const timer = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(timer);
  }, [cooldownMs]);

  const resizeTextarea = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(160, Math.max(24, el.scrollHeight))}px`;
  }, []);

  useEffect(() => {
    resizeTextarea();
  }, [text, resizeTextarea]);

  const applyMentionChoice = useCallback(
    (option: (typeof mentionOptions)[number]) => {
      if (!mentionQuery) return;
      const label = option.label;
      const inserted = insertBotGroupMention(
        textRef.current,
        { start: mentionQuery.start, end: caretRef.current },
        label,
      );
      const nextTracked = retainBotGroupTrackedMentions(textRef.current, inserted.text, {
        members: mentionRoster,
        allLabels,
        allBotLabels,
        tracked: trackedMentions,
        editStart: mentionQuery.start,
        editEnd: caretRef.current,
      });
      if (option.kind === 'member') {
        nextTracked.push({
          botId: option.member.botId,
          label,
          start: mentionQuery.start,
        });
      }
      textRef.current = inserted.text;
      caretRef.current = inserted.caret;
      trackedMentionsRef.current = nextTracked;
      selectionRef.current = { start: inserted.caret, end: inserted.caret };
      pendingSelectionRef.current = { start: inserted.caret, end: inserted.caret };
      setText(inserted.text);
      setCaret(inserted.caret);
      setTrackedMentions(nextTracked);
      setMentionDismissedAt(null);
      setMentionHighlight(null);
      requestAnimationFrame(() => {
        pendingSelectionRef.current = null;
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(inserted.caret, inserted.caret);
        }
      });
    },
    [mentionQuery, mentionRoster, allLabels, allBotLabels, trackedMentions],
  );

  const restore = useCallback(
    (entry: OutboxEntry, files: readonly StashedDraftAttachment[]) => {
      const current = textRef.current;
      const { quotes, body } = parseBotGroupSelectionQuotes(entry.text);
      const nextText = [body, current].filter(Boolean).join('\n');
      const shift = nextText.length - current.length;
      const quote = entry.group?.quote ?? null;
      const nextTracked = [
        ...(entry.group?.trackedMentions ?? []),
        ...trackedMentionsRef.current.map((item) => ({ ...item, start: item.start + shift })),
      ];
      textRef.current = nextText;
      caretRef.current = body.length;
      trackedMentionsRef.current = nextTracked;
      selectionRef.current = { start: body.length, end: body.length };
      pendingSelectionRef.current = { start: body.length, end: body.length };
      setText(nextText);
      setCaret(body.length);
      setTrackedMentions(nextTracked);
      setMentionDismissedAt(null);
      setAttachments((prev) => [
        ...files.map(({ file, uploaded }, index) => ({
          localId: `${entry.clientId}-${index}`,
          file,
          fileName: uploaded.originalName || uploaded.name,
          deviceId: executorId ?? entry.deviceId,
          previewUrl: null,
          uploading: false,
          uploaded: file && entry.deviceId !== executorId ? null : uploaded,
          failed: false,
          protectedUpload: entry.uncertain,
        })),
        ...prev,
      ]);
      if (quote) onRestoreQuote(quote);
      if (quotes.length > 0) onSelectionQuotesChange((present) => [...quotes, ...present]);
      requestAnimationFrame(() => {
        pendingSelectionRef.current = null;
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(body.length, body.length);
      });
    },
    [executorId, onRestoreQuote, onSelectionQuotesChange],
  );

  const enqueueFiles = useCallback(
    (files: readonly File[]) => {
      if (!canAttach || !executorId || files.length === 0) return;
      const remaining = BOT_GROUP_ATTACHMENTS_MAX - attachmentsRef.current.length;
      if (remaining <= 0) return;
      const accepted = files.slice(0, remaining);
      const targetDeviceId = executorId;
      for (const file of accepted) {
        const localId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const previewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : null;
        liveDraftIdsRef.current.add(localId);
        setAttachments((prev) => [
          ...prev,
          {
            localId,
            file,
            fileName: file.name,
            deviceId: targetDeviceId,
            previewUrl,
            uploading: hostOnline,
            uploaded: null,
            failed: false,
          },
        ]);
        if (!hostOnline) continue;
        const ac = new AbortController();
        uploadAbortsRef.current.set(localId, ac);
        const upload = api.uploadAttachment(targetDeviceId, file, { signal: ac.signal });
        uploadsRef.current.set(localId, upload);
        const settle = (patch: Partial<DraftAttachmentItem>) =>
          setAttachments((prev) =>
            prev.map((item) =>
              item.localId === localId ? { ...item, uploading: false, ...patch } : item,
            ),
          );
        void upload
          .then((uploaded) => {
            if (handedOffRef.current.delete(localId)) return;
            if (!liveDraftIdsRef.current.has(localId)) {
              void api.discardUploadedAttachment(uploaded).catch(() => undefined);
              return;
            }
            settle({ uploaded });
          })
          .catch(() => {
            if (handedOffRef.current.delete(localId)) return;
            if (liveDraftIdsRef.current.has(localId)) settle({ failed: true });
          })
          .finally(() => {
            uploadsRef.current.delete(localId);
            uploadAbortsRef.current.delete(localId);
          });
      }
    },
    [canAttach, executorId, hostOnline],
  );

  useImperativeHandle(
    ref,
    () => ({
      restore,
      addFiles(targetGroupId: string, files: readonly File[]) {
        if (targetGroupId === groupId) enqueueFiles(files);
      },
      hasRoomFor(fileCount: number) {
        if (fileCount === 0) return true;
        const fits = attachmentsRef.current.length + fileCount <= BOT_GROUP_ATTACHMENTS_MAX;
        setRoomNeeded(fits ? 0 : fileCount);
        return fits && canAttach;
      },
      insertMemberMention(member: BotGroupMemberView) {
        if (!canSend) return;
        const label = chatGroupHumanDisplayName(member);
        const target = label === member.name ? member : { ...member, name: label };
        const el = textareaRef.current;
        const selection =
          pendingSelectionRef.current ??
          (el
            ? {
                start: el.selectionStart ?? caretRef.current,
                end: el.selectionEnd ?? caretRef.current,
              }
            : selectionRef.current);
        const next = insertBotGroupMemberMention(
          textRef.current,
          trackedMentionsRef.current,
          selection,
          target,
        );
        if (!next) return;
        if (!next.duplicated) {
          textRef.current = next.text;
          caretRef.current = next.caret;
          trackedMentionsRef.current = next.tracked;
          selectionRef.current = { start: next.caret, end: next.caret };
          pendingSelectionRef.current = { start: next.caret, end: next.caret };
          setText(next.text);
          setCaret(next.caret);
          setTrackedMentions(next.tracked);
          setMentionDismissedAt(null);
        }
        requestAnimationFrame(() => {
          pendingSelectionRef.current = null;
          const input = textareaRef.current;
          if (input) {
            input.focus();
            input.setSelectionRange(next.caret, next.caret);
          }
        });
      },
      focus() {
        textareaRef.current?.focus();
      },
    }),
    [canSend, canAttach, restore, enqueueFiles, groupId],
  );

  const removeAttachment = useCallback(
    (localId: string) => {
      setAttachments((prev) => {
        const target = prev.find((item) => item.localId === localId);
        if (target) disposeAttachmentItems([target], true);
        return prev.filter((item) => item.localId !== localId);
      });
    },
    [disposeAttachmentItems],
  );

  const hasFailedAttachment = attachments.some((item) => item.failed);
  const outgoingText = formatBotGroupSelectionQuotes(selectionQuotes, text.trim()).trim();
  const tooLong = outgoingText.length > BOT_GROUP_MESSAGE_MAX_CHARS;
  const hasContent = outgoingText.length > 0 || attachments.length > 0;
  const submitDisabled =
    !canSend ||
    attachments.some((item) => !item.uploaded && !item.file) ||
    cooldownSeconds > 0 ||
    tooLong ||
    attachments.length > BOT_GROUP_ATTACHMENTS_MAX ||
    !hasContent;

  const handleSubmit = useCallback(() => {
    if (submitDisabled || !group) return;
    const payloadText = text.trim();
    const leadingTrim = text.length - text.trimStart().length;
    const sentTrackedMentions = trackedMentions.map((item) => ({
      ...item,
      start: Math.max(0, item.start - leadingTrim),
    }));
    const items = attachmentsRef.current;
    const queued = onSend({
      text: outgoingText,
      mentions: resolveBotGroupMentions(payloadText, {
        members: mentionRoster,
        allLabels,
        allBotLabels,
        tracked: sentTrackedMentions,
      }),
      trackedMentions: sentTrackedMentions,
      quote: quoteTarget,
      attachments: items.map(({ localId, file, uploaded }) => ({
        file,
        uploaded,
        upload: uploadsRef.current.get(localId),
      })),
    });
    if (!queued) return;
    for (const { localId } of items) {
      if (uploadsRef.current.has(localId)) handedOffRef.current.add(localId);
      uploadAbortsRef.current.delete(localId);
    }
    textRef.current = '';
    caretRef.current = 0;
    trackedMentionsRef.current = [];
    selectionRef.current = { start: 0, end: 0 };
    pendingSelectionRef.current = null;
    setText('');
    setCaret(0);
    setTrackedMentions([]);
    setMentionDismissedAt(null);
    setMentionHighlight(null);
    setAttachments([]);
    if (quoteTarget) onClearQuote();
    if (selectionQuotes.length > 0) onSelectionQuotesChange(() => []);
    disposeAttachmentItems(items, false);
    const now = Date.now();
    const key = `${scopeKey}\0${group.id}`;
    setLastSelfSendByGroup((prev) => ({ ...prev, [key]: now }));
    setNowMs(now);
  }, [
    submitDisabled,
    group,
    scopeKey,
    text,
    outgoingText,
    mentionRoster,
    allLabels,
    allBotLabels,
    trackedMentions,
    quoteTarget,
    selectionQuotes,
    onClearQuote,
    onSelectionQuotesChange,
    onSend,
    disposeAttachmentItems,
  ]);

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(e)) return;
    if (mentionOptions.length > 0 && mentionQuery) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        highlightMention(mentionOptions[(mentionIndex + 1) % mentionOptions.length]!, false);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        highlightMention(
          mentionOptions[(mentionIndex - 1 + mentionOptions.length) % mentionOptions.length]!,
          false,
        );
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const chosen = mentionOptions[mentionIndex] ?? mentionOptions[0];
        if (chosen) applyMentionChoice(chosen);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMentionDismissedAt(mentionQuery.start);
        return;
      }
    }
    if (e.key === 'Escape' && quoteTarget) {
      e.preventDefault();
      onClearQuote();
      return;
    }
    if (e.key === 'Enter') {
      const hasMod = e.metaKey || e.ctrlKey;
      const plainEnter = !e.shiftKey && !e.altKey && !hasMod;
      const shouldSend =
        sendMode === 'enter'
          ? plainEnter
          : sendMode === 'multiline-mod-enter'
            ? hasMod || (plainEnter && !textRef.current.includes('\n'))
            : hasMod;
      if (shouldSend) {
        e.preventDefault();
        handleSubmit();
      }
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!canAttach) return;
    const files = Array.from(e.clipboardData?.files ?? []);
    if (files.length > 0) {
      e.preventDefault();
      enqueueFiles(files);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    if (!canAttach) return;
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length > 0) enqueueFiles(files);
  };

  const triggerMentionPicker = () => {
    if (!canSend) return;
    const current = textRef.current;
    const pos = Math.max(0, Math.min(caretRef.current, current.length));
    const needsSpace = pos > 0 && !/\s/.test(current[pos - 1] ?? '');
    const insert = needsSpace ? ' @' : '@';
    const next = `${current.slice(0, pos)}${insert}${current.slice(pos)}`;
    const nextCaret = pos + insert.length;
    textRef.current = next;
    caretRef.current = nextCaret;
    selectionRef.current = { start: nextCaret, end: nextCaret };
    pendingSelectionRef.current = { start: nextCaret, end: nextCaret };
    setText(next);
    setCaret(nextCaret);
    setMentionDismissedAt(null);
    requestAnimationFrame(() => {
      pendingSelectionRef.current = null;
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  if (readOnlyReason) {
    return (
      <div className="nara-composer-outer nara-bg-composer-outer">
        <div className="nara-bg-readonly-banner" role="status">
          {readOnlyReason}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`nara-composer-outer nara-bg-composer-outer ${dragOver ? 'is-drag-over' : ''}`}
      onDragOver={(e) => {
        if (!canAttach) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
    >
      <div className="nara-bg-composer-anchor">
        {mentionQuery && mentionOptions.length > 0 && (
          <div ref={mentionListRef} className="nara-bg-mention-popover" role="listbox">
            {mentionOptions.map((option, idx) => {
              const active = idx === mentionIndex;
              const member = option.kind === 'member' ? option.member : null;
              const hint =
                option.kind === 'member'
                  ? option.ownBuddy
                    ? 'ownBuddy'
                    : (option.badge ?? option.recommended)
                  : undefined;
              return (
                <Fragment key={mentionOptionKey(option)}>
                  {option.dividerBefore && (
                    <hr className="nara-bg-mention-divider" aria-hidden="true" />
                  )}
                  <button
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`nara-bg-mention-item ${member ? '' : 'is-broadcast'} ${active ? 'active' : ''}`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applyMentionChoice(option);
                    }}
                    onMouseMove={(e) => {
                      if (!active && (e.movementX !== 0 || e.movementY !== 0)) {
                        highlightMention(option, true);
                      }
                    }}
                  >
                    {member ? (
                      <BotGroupListAvatar
                        member={member}
                        index={idx}
                        executorId={executorId}
                        hostOnline={hostOnline}
                        size={22}
                      />
                    ) : (
                      <span className="nara-bg-mention-broadcast-icon">
                        <Users size={13} />
                      </span>
                    )}
                    <span className="nara-bg-mention-item-name" title={option.label}>
                      {member ? <BotGroupListName member={member} /> : `@${option.label}`}
                    </span>
                    {hint && (
                      <span className="nara-bg-member-badge">{t(MENTION_HINT_KEYS[hint])}</span>
                    )}
                  </button>
                </Fragment>
              );
            })}
          </div>
        )}

        <div className="nara-dock nara-bg-dock">
          {quoteTarget && (
            <div className="nara-bg-composer-quote">
              <Reply size={13} aria-hidden="true" />
              <span className="nara-bg-composer-quote-author">
                {t('botGroup.quote.replyingTo', { name: quoteTarget.authorName })}
              </span>
              <span className="nara-bg-composer-quote-text">
                {assistantPlainText(botGroupOwnWords(quoteTarget.content)).replace(/\s+/g, ' ').trim()}
              </span>
              <button
                type="button"
                className="nara-icon-btn nara-bg-composer-quote-close"
                onClick={onClearQuote}
                aria-label={t('botGroup.quote.remove')}
                title={t('botGroup.quote.remove')}
              >
                <X size={13} />
              </button>
            </div>
          )}

          <BotGroupSelectionQuoteChips
            quotes={selectionQuotes}
            onRemove={(quote) => {
              onSelectionQuotesChange((present) => present.filter((item) => item !== quote));
              textareaRef.current?.focus();
            }}
          />

          {attachments.length > 0 && (
            <div className="nara-bg-composer-attachments">
              {attachments.map((item) => (
                <div
                  key={item.localId}
                  className={`nara-bg-composer-att ${item.failed ? 'is-error' : ''}`}
                >
                  {item.previewUrl ? (
                    <img
                      src={item.previewUrl}
                      alt={item.fileName}
                      className="nara-bg-composer-att-thumb"
                    />
                  ) : (
                    <FileText size={13} aria-hidden="true" />
                  )}
                  <span className="nara-bg-composer-att-name">{item.fileName}</span>
                  {item.uploading && <span className="nara-bg-live-dot" aria-hidden="true" />}
                  <button
                    type="button"
                    className="nara-icon-btn nara-bg-composer-att-rm"
                    onClick={() => removeAttachment(item.localId)}
                    aria-label={t('botGroup.quote.remove')}
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
              {hasFailedAttachment && (
                <div className="nara-bg-composer-att-error">{t('botGroup.error.uploadFailed')}</div>
              )}
              {attachments.length + roomNeeded > BOT_GROUP_ATTACHMENTS_MAX && (
                <div className="nara-bg-composer-att-error" role="status">
                  {t('composer.attachErrLimit', { max: BOT_GROUP_ATTACHMENTS_MAX })}
                </div>
              )}
            </div>
          )}

          <div className="nara-dock-body">
            <textarea
              ref={textareaRef}
              className="nara-bg-textarea"
              rows={1}
              maxLength={BOT_GROUP_MESSAGE_MAX_CHARS}
              value={text}
              placeholder={
                hostOnline
                  ? t('botGroup.composer.placeholder', { name: group?.name ?? '' })
                  : t('outbox.waitingTurn')
              }
              onChange={(e) => {
                const prevText = textRef.current;
                const nextText = e.target.value;
                const nextCaret = e.target.selectionStart ?? nextText.length;
                const nextEnd = e.target.selectionEnd ?? nextCaret;
                pendingSelectionRef.current = null;
                textRef.current = nextText;
                caretRef.current = nextCaret;
                selectionRef.current = { start: nextCaret, end: nextEnd };
                setText(nextText);
                setCaret(nextCaret);
                setTrackedMentions((prev) => {
                  const next = retainBotGroupTrackedMentions(prevText, nextText, {
                    members: mentionRoster,
                    allLabels,
                    allBotLabels,
                    tracked: prev,
                  });
                  trackedMentionsRef.current = next;
                  return next;
                });
                if (mentionDismissedAt !== null && nextCaret <= mentionDismissedAt) {
                  setMentionDismissedAt(null);
                }
              }}
              onSelect={(e) => {
                pendingSelectionRef.current = null;
                const start = e.currentTarget.selectionStart ?? text.length;
                const end = e.currentTarget.selectionEnd ?? start;
                caretRef.current = start;
                selectionRef.current = { start, end };
                setCaret(start);
              }}
              onFocus={preloadBotGroupMentionSearch}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
            />
          </div>

          <div className="nara-dock-tools">
            <div className="nara-dock-controls">
              <button
                type="button"
                className="nara-attach-btn"
                onClick={triggerMentionPicker}
                title={t('botGroup.composer.mention')}
                aria-label={t('botGroup.composer.mention')}
              >
                <AtSign size={15} />
              </button>
              {canAttach && (
                <>
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    hidden
                    onChange={(e) => {
                      const files = Array.from(e.target.files ?? []);
                      e.target.value = '';
                      if (files.length > 0) enqueueFiles(files);
                    }}
                  />
                  <button
                    type="button"
                    className="nara-attach-btn"
                    onClick={() => fileInputRef.current?.click()}
                    title={t('composer.attach')}
                    aria-label={t('composer.attach')}
                  >
                    <Paperclip size={15} />
                  </button>
                </>
              )}
              {tooLong && (
                <span className="nara-bg-slowmode-pill is-over" role="status">
                  {t('botGroup.composer.tooLong', { max: BOT_GROUP_MESSAGE_MAX_CHARS })}
                </span>
              )}
              {cooldownSeconds > 0 && (
                <span className="nara-bg-slowmode-pill">
                  {t('botGroup.composer.slowmodeWait', { seconds: cooldownSeconds })}
                </span>
              )}
            </div>

            <div className="nara-dock-action">
              {!hasContent && canStopRound ? (
                <button
                  type="button"
                  className="nara-stop-circle"
                  disabled={busyAction !== null}
                  onClick={onStop}
                  title={t('botGroup.composer.stop')}
                  aria-label={t('botGroup.composer.stop')}
                >
                  <Square size={12} fill="currentColor" />
                </button>
              ) : (
                <button
                  type="button"
                  className="nara-send-circle"
                  disabled={submitDisabled}
                  onClick={() => handleSubmit()}
                  title={t('thread.send')}
                  aria-label={t('thread.send')}
                >
                  <ArrowUp size={16} strokeWidth={2.2} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
