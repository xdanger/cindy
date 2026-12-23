import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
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
  filterBotGroupMentionCandidates,
  findBotGroupMentionQuery,
  insertBotGroupMention,
  resolveBotGroupMentions,
  retainBotGroupTrackedMentions,
  type BotGroupTrackedMention,
} from '@cindy/maker-shared/botGroupMentions';
import {
  botGroupMentionOptions,
  canMentionAllInBotGroup,
  canMentionBotGroupMember,
  chatGroupMentionRoster,
  sortBotGroupMentionCandidates,
} from '@cindy/maker-shared/botGroupPresentation';
import type { NaraSerializedAttachment } from '../../attachments';
import { api } from '../../api';
import { useI18n } from '../../i18n';
import { isImeComposing } from '../../ime';
import type { CacheInvalidationGenerations } from '../../scopedStorage';
import type { ComposerSendMode } from '../../shortcuts';
import type { FailedSend } from '../../failedSends';
import type { GroupSelectionQuotes, UpdateGroupSelectionQuotes } from '../../groupSelectionQuotes';
import type {
  SendBotGroupMessageParams,
  SendBotGroupMessageResult,
} from '../../useBotGroupChat';
import { assistantPlainText } from '../AssistantBody';
import { BotIdentityAvatar } from '../BuddyAvatar';
import { canStopBotGroupRound } from './BotGroupLiveStrip';
import { BotGroupSelectionQuoteChips } from './BotGroupSelectionQuotes';

export interface BotGroupComposerHandle {
  insertMemberMention: (member: BotGroupMemberView) => void;
  focus: () => void;
  restore: (send: FailedSend) => void;
}

interface DraftAttachmentItem {
  localId: string;
  fileName: string;
  deviceId: string;
  previewUrl: string | null;
  uploading: boolean;
  uploaded: NaraSerializedAttachment | null;
  failed: boolean;
  protectedUpload?: boolean;
}

interface RetryAttempt {
  signature: string;
  clientId: string;
  afterSequence: number;
}

function buildRetrySignature(
  groupId: string,
  text: string,
  mentions: BotGroupMention,
  quoteMessageId: string | undefined,
  attachments: readonly NaraSerializedAttachment[],
): string {
  return JSON.stringify([
    groupId,
    text,
    mentions.all === true,
    mentions.allBots === true,
    [...(mentions.botIds ?? [])].sort(),
    quoteMessageId ?? '',
    attachments.map((att) => att.id || att.path || att.name),
  ]);
}

export const BotGroupComposer = forwardRef<
  BotGroupComposerHandle,
  {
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
    captureDraftGenerations: () => CacheInvalidationGenerations;
    onSend: (params: SendBotGroupMessageParams) => Promise<SendBotGroupMessageResult>;
    onStop: () => void;
    onSendHeldChange: (held: boolean) => void;
  }
>(function BotGroupComposer(
  {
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
    captureDraftGenerations,
    onSend,
    onStop,
    onSendHeldChange,
  },
  ref,
) {
  const { t } = useI18n();
  const [text, setText] = useState('');
  const [caret, setCaret] = useState(0);
  const [trackedMentions, setTrackedMentions] = useState<BotGroupTrackedMention[]>([]);
  const [mentionDismissedAt, setMentionDismissedAt] = useState<number | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [sendingGroups, setSendingGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [attachments, setAttachments] = useState<DraftAttachmentItem[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [lastSelfSendByGroup, setLastSelfSendByGroup] = useState<Record<string, number>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const attachmentsRef = useRef<DraftAttachmentItem[]>(attachments);
  attachmentsRef.current = attachments;
  const uploadAbortsRef = useRef<Map<string, AbortController>>(new Map());
  const liveDraftIdsRef = useRef<Set<string>>(new Set());
  const retryAttemptRef = useRef<RetryAttempt | null>(null);
  const mountedRef = useRef(true);
  const textRef = useRef(text);
  textRef.current = text;
  const caretRef = useRef(caret);
  caretRef.current = caret;

  const groupId = group?.id ?? '';
  const activeGroupIdRef = useRef(groupId);
  activeGroupIdRef.current = groupId;
  const sending = Boolean(groupId && sendingGroups.has(groupId));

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
    setTrackedMentions([]);
    setMentionDismissedAt(null);
    setMentionIndex(0);
    setText('');
    setCaret(0);
    retryAttemptRef.current = null;
    setAttachments((prev) => {
      disposeAttachmentItems(prev, true);
      return [];
    });
  }, [groupId, disposeAttachmentItems]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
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
    if (!hostOnline) return t('botGroup.state.offline');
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
  const canStopRound = Boolean(canSend && group && canStopBotGroupRound(group));

  useEffect(() => {
    setAttachments((prev) => {
      if (prev.length === 0) return prev;
      const incompatible = prev.filter(
        (item) => !canRetainAttachments || item.deviceId !== executorId,
      );
      if (incompatible.length === 0) return prev;
      disposeAttachmentItems(incompatible, true);
      return prev.filter((item) => canRetainAttachments && item.deviceId === executorId);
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

  const mentionQuery = useMemo(() => {
    if (!canSend || !group) return null;
    const found = findBotGroupMentionQuery(text, caret, mentionRoster);
    if (!found) return null;
    if (mentionDismissedAt === found.start) return null;
    return found;
  }, [canSend, group, text, caret, mentionRoster, mentionDismissedAt]);

  const mentionOptions = useMemo(() => {
    if (!mentionQuery || !group) return [];
    const matches = filterBotGroupMentionCandidates(mentionQuery.query, mentionRoster);
    return botGroupMentionOptions(matches, mentionQuery.query, {
      ...(allowAll ? { all: t('botGroup.composer.everyone') } : {}),
      ...(allowAllBots ? { allBots: t('botGroup.composer.allBuddies') } : {}),
    });
  }, [mentionQuery, group, mentionRoster, allowAll, allowAllBots, t]);

  useEffect(() => {
    setMentionIndex(0);
  }, [mentionQuery?.start, mentionQuery?.query, mentionOptions.length]);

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

  const latestSelfMessageAt = useMemo(() => {
    const localSentAt = groupId ? (lastSelfSendByGroup[groupId] ?? 0) : 0;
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
  }, [group, groupId, lastSelfSendByGroup]);

  const cooldownMs =
    slowmodeSeconds > 0 && latestSelfMessageAt > 0
      ? computeBotGroupSlowmodeCooldownMs({
          intervalSeconds: slowmodeSeconds,
          lastSentAt: latestSelfMessageAt,
          now: nowMs,
        })
      : 0;
  const cooldownSeconds = cooldownMs > 0 ? Math.ceil(cooldownMs / 1000) : 0;

  const sendHeld = sending || cooldownSeconds > 0;
  useEffect(() => {
    onSendHeldChange(sendHeld);
  }, [sendHeld, onSendHeldChange]);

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
      const label =
        option.kind === 'member'
          ? option.member.displayName || option.member.name
          : option.label;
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
      setText(inserted.text);
      setCaret(inserted.caret);
      setTrackedMentions(nextTracked);
      setMentionDismissedAt(null);
      requestAnimationFrame(() => {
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
    (send: FailedSend, updateQuotes: UpdateGroupSelectionQuotes = onSelectionQuotesChange) => {
      const current = textRef.current;
      const { quotes, body } = parseBotGroupSelectionQuotes(send.text);
      const nextText = [body, current].filter(Boolean).join('\n');
      const shift = nextText.length - current.length;
      const quote = send.group?.quote ?? null;
      retryAttemptRef.current =
        send.uncertain && send.group
          ? {
              signature: buildRetrySignature(
                groupId,
                send.text,
                send.group.mentions,
                quote?.id,
                send.attachments,
              ),
              clientId: send.clientId,
              afterSequence: send.group.afterSequence,
            }
          : null;
      setText(nextText);
      setCaret(body.length);
      setTrackedMentions([
        ...(send.group?.trackedMentions ?? []),
        ...trackedMentions.map((item) => ({ ...item, start: item.start + shift })),
      ]);
      setMentionDismissedAt(null);
      setAttachments((prev) => [
        ...send.attachments.map((uploaded, index) => ({
          localId: `${send.clientId}-${index}`,
          fileName: uploaded.originalName || uploaded.name,
          deviceId: send.deviceId,
          previewUrl: null,
          uploading: false,
          uploaded,
          failed: false,
          protectedUpload: send.uncertain,
        })),
        ...prev,
      ]);
      if (quote) onRestoreQuote(quote);
      if (quotes.length > 0) updateQuotes((present) => [...quotes, ...present]);
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(body.length, body.length);
      });
    },
    [groupId, trackedMentions, onRestoreQuote, onSelectionQuotesChange],
  );
  const restoreRef = useRef(restore);
  restoreRef.current = restore;

  useImperativeHandle(
    ref,
    () => ({
      restore: (send: FailedSend) => restore(send),
      insertMemberMention(member: BotGroupMemberView) {
        if (!canSend) return;
        const label = member.displayName || member.name;
        const currentText = textRef.current;
        const pos = Math.max(0, Math.min(caretRef.current, currentText.length));
        const needsSpaceBefore = pos > 0 && !/\s/.test(currentText[pos - 1] ?? '');
        const prefix = needsSpaceBefore ? ' ' : '';
        const inserted = insertBotGroupMention(
          `${currentText.slice(0, pos)}${prefix}${currentText.slice(pos)}`,
          { start: pos + prefix.length, end: pos + prefix.length },
          label,
        );
        const nextTracked = retainBotGroupTrackedMentions(currentText, inserted.text, {
          members: mentionRoster,
          allLabels,
          allBotLabels,
          tracked: trackedMentions,
          editStart: pos,
          editEnd: pos,
        });
        nextTracked.push({
          botId: member.botId,
          label,
          start: pos + prefix.length,
        });
        setText(inserted.text);
        setCaret(inserted.caret);
        setTrackedMentions(nextTracked);
        setMentionDismissedAt(null);
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(inserted.caret, inserted.caret);
          }
        });
      },
      focus() {
        textareaRef.current?.focus();
      },
    }),
    [canSend, mentionRoster, allLabels, allBotLabels, trackedMentions, restore],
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
        const ac = new AbortController();
        uploadAbortsRef.current.set(localId, ac);
        liveDraftIdsRef.current.add(localId);
        setAttachments((prev) => [
          ...prev,
          {
            localId,
            fileName: file.name,
            deviceId: targetDeviceId,
            previewUrl,
            uploading: true,
            uploaded: null,
            failed: false,
          },
        ]);
        void api
          .uploadAttachment(targetDeviceId, file, { signal: ac.signal })
          .then((uploaded) => {
            uploadAbortsRef.current.delete(localId);
            if (!liveDraftIdsRef.current.has(localId)) {
              void api.discardUploadedAttachment(uploaded).catch(() => undefined);
              return;
            }
            setAttachments((prev) =>
              prev.map((item) =>
                item.localId === localId
                  ? { ...item, uploading: false, uploaded, failed: false }
                  : item,
              ),
            );
          })
          .catch(() => {
            uploadAbortsRef.current.delete(localId);
            if (!liveDraftIdsRef.current.has(localId)) return;
            setAttachments((prev) =>
              prev.map((item) =>
                item.localId === localId ? { ...item, uploading: false, failed: true } : item,
              ),
            );
          });
      }
    },
    [canAttach, executorId],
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

  const hasUploading = attachments.some((item) => item.uploading);
  const hasFailedAttachment = attachments.some((item) => item.failed);
  const uploadedAttachments = useMemo(
    () => attachments.flatMap((item) => (item.uploaded ? [item.uploaded] : [])),
    [attachments],
  );
  const outgoingText = formatBotGroupSelectionQuotes(selectionQuotes, text.trim()).trim();
  const tooLong = outgoingText.length > BOT_GROUP_MESSAGE_MAX_CHARS;
  const hasContent = outgoingText.length > 0 || uploadedAttachments.length > 0;
  const submitDisabled =
    !canSend ||
    sending ||
    hasUploading ||
    hasFailedAttachment ||
    cooldownSeconds > 0 ||
    tooLong ||
    attachments.length > BOT_GROUP_ATTACHMENTS_MAX ||
    !hasContent;

  const handleSubmit = useCallback(async () => {
    if (submitDisabled || !group) return;
    const submitGroupId = group.id;
    const payloadText = text.trim();
    const leadingTrim = text.length - text.trimStart().length;
    const restoredTrackedMentions = trackedMentions.map((item) => ({
      ...item,
      start: Math.max(0, item.start - leadingTrim),
    }));
    const mentions = resolveBotGroupMentions(payloadText, {
      members: mentionRoster,
      allLabels,
      allBotLabels,
      tracked: restoredTrackedMentions,
    });
    const prevDraftAttachments = attachmentsRef.current;
    const toSendAttachments = uploadedAttachments;
    const capturedQuote = quoteTarget;
    const signature = buildRetrySignature(
      submitGroupId,
      outgoingText,
      mentions,
      capturedQuote?.id,
      toSendAttachments,
    );
    const retry = retryAttemptRef.current?.signature === signature ? retryAttemptRef.current : null;
    const afterSequence = retry?.afterSequence ??
      group.messages.reduce((last, msg) => Math.max(last, msg.sequence), 0);

    const draftGenerations = captureDraftGenerations();
    setSendingGroups((prev) => new Set([...prev, submitGroupId]));
    setText('');
    setCaret(0);
    setTrackedMentions([]);
    setMentionDismissedAt(null);
    setAttachments([]);
    if (capturedQuote) onClearQuote();
    if (selectionQuotes.length > 0) onSelectionQuotesChange(() => []);
    retryAttemptRef.current = null;

    const result = await onSend({
      text: outgoingText,
      mentions,
      trackedMentions: restoredTrackedMentions,
      quote: capturedQuote,
      attachments: toSendAttachments,
      clientId: retry?.clientId,
      afterSequence,
      uncertain: retry !== null,
    });
    const lost = !result.ok && !result.kept;
    const restorable = lost && mountedRef.current && activeGroupIdRef.current === submitGroupId;
    disposeAttachmentItems(prevDraftAttachments, lost && !restorable && !result.uncertain);
    if (!mountedRef.current) return;
    setSendingGroups((prev) => {
      if (!prev.has(submitGroupId)) return prev;
      const next = new Set(prev);
      next.delete(submitGroupId);
      return next;
    });
    if (result.ok) {
      const now = Date.now();
      setLastSelfSendByGroup((prev) => ({ ...prev, [submitGroupId]: now }));
      setNowMs(now);
    } else if (restorable) {
      restoreRef.current({
        clientId: result.clientId,
        createdAt: Date.now(),
        text: outgoingText,
        attachments: toSendAttachments,
        deviceId: executorId ?? '',
        reason: '',
        ...(result.uncertain ? { uncertain: true } : {}),
        group: {
          mentions,
          trackedMentions: restoredTrackedMentions,
          quote: capturedQuote,
          afterSequence,
          placedAfter: afterSequence,
        },
      }, (change) => onSelectionQuotesChange(change, draftGenerations));
    }
  }, [
    submitDisabled,
    group,
    text,
    outgoingText,
    mentionRoster,
    allLabels,
    allBotLabels,
    trackedMentions,
    uploadedAttachments,
    quoteTarget,
    selectionQuotes,
    onClearQuote,
    onSelectionQuotesChange,
    captureDraftGenerations,
    onSend,
    executorId,
    disposeAttachmentItems,
  ]);

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(e)) return;
    if (mentionOptions.length > 0 && mentionQuery) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionIndex((idx) => (idx + 1) % mentionOptions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIndex((idx) => (idx - 1 + mentionOptions.length) % mentionOptions.length);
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
        void handleSubmit();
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
    setText(next);
    setCaret(nextCaret);
    setMentionDismissedAt(null);
    requestAnimationFrame(() => {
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
          <div className="nara-bg-mention-popover" role="listbox">
            {mentionOptions.map((option, idx) => {
              const active = idx === mentionIndex;
              if (option.kind === 'member') {
                const member = option.member;
                const name = member.displayName || member.name;
                return (
                  <button
                    key={`m:${member.botId}`}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`nara-bg-mention-item ${active ? 'active' : ''}`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applyMentionChoice(option);
                    }}
                    onMouseEnter={() => setMentionIndex(idx)}
                  >
                    <BotIdentityAvatar
                      identity={{
                        name,
                        avatar: member.avatar,
                        avatarUrl: member.avatarUrl,
                        avatarColor: member.avatarColor,
                        executorId: member.homeDeviceId || executorId,
                        executorOnline: hostOnline,
                      }}
                      size={22}
                    />
                    <span className="nara-bg-mention-item-name">{name}</span>
                    {member.actorKind === 'bot' && (
                      <span className="nara-bg-member-badge">
                        {member.assistant
                          ? t('botGroup.role.assistant')
                          : t('botGroup.role.buddy')}
                      </span>
                    )}
                  </button>
                );
              }
              return (
                <button
                  key={`b:${option.kind}`}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`nara-bg-mention-item is-broadcast ${active ? 'active' : ''}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyMentionChoice(option);
                  }}
                  onMouseEnter={() => setMentionIndex(idx)}
                >
                  <span className="nara-bg-mention-broadcast-icon">
                    <Users size={13} />
                  </span>
                  <span className="nara-bg-mention-item-name">@{option.label}</span>
                </button>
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
            </div>
          )}

          <div className="nara-dock-body">
            <textarea
              ref={textareaRef}
              className="nara-bg-textarea"
              rows={1}
              maxLength={BOT_GROUP_MESSAGE_MAX_CHARS}
              value={text}
              placeholder={t('botGroup.composer.placeholder', { name: group?.name ?? '' })}
              onChange={(e) => {
                const prevText = textRef.current;
                const nextText = e.target.value;
                const nextCaret = e.target.selectionStart ?? nextText.length;
                setText(nextText);
                setCaret(nextCaret);
                setTrackedMentions((prev) =>
                  retainBotGroupTrackedMentions(prevText, nextText, {
                    members: mentionRoster,
                    allLabels,
                    allBotLabels,
                    tracked: prev,
                  }),
                );
                if (mentionDismissedAt !== null && nextCaret <= mentionDismissedAt) {
                  setMentionDismissedAt(null);
                }
              }}
              onSelect={(e) => {
                setCaret(e.currentTarget.selectionStart ?? text.length);
              }}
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
                  onClick={() => void handleSubmit()}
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
