import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type { MessageSender } from '@cindy/maker-shared/message-sender';
import {
  buildAgentNetSettingsTarget,
  canOpenAgentNetSettings,
  resolveAgentNetPromptMode,
} from '../../agentNetPrompt';
import { api } from '../../api';
import { fileTabForTarget, type FilePreviewTarget } from '../../filePreview';
import type { MessageKey } from '../../i18n';
import { createSettingsLinkOpener } from '../../messageLinks';
import { randomUuid } from '../../net/browserCrypto';
import { isDeviceMissingChannelError } from '../../net/channelErrors';
import {
  claimRichAnswerSendId,
  releaseRichAnswerSendId,
  richAnswerStillSignedIn,
  type RichAnswerHost,
} from '../../richAnswerHost';
import { INPUT_RETAINED_UNSENT_ERROR_CODE } from '../../runtimeErrorCodes';
import { THREAD_CHAT_TAB_ID, type ThreadFeatureTab } from '../../threadTabs';
import type { TranscriptItem } from '../../transcriptModel';
import { isTurnBoundary } from '../../turnFold';
import type { RunnerDevice, UnifiedThread } from '../../types';
import { useHorizontalScrollStrip } from '../../useHorizontalScrollStrip';
import type { LightboxImageTarget } from '../ComposerAttachments';
import type { MarkdownComposerHandle } from '../MarkdownComposer';
import type { ThreadViewProps } from './types';
import type { useThreadModelSwitchQueue } from './useThreadModelSwitchQueue';
import type { useThreadScrollPagination } from './useThreadScrollPagination';

export interface TranscriptActionMeta {
  showBar: boolean[];
  canForkRow: boolean[];
  lastCompletedAssistantIndex: number;
  growingAssistantIndex: number;
}

export function computeTranscriptActionMeta(
  transcriptItems: readonly TranscriptItem[],
  opts: { hasMoreOlder: boolean; inTurn: boolean; threadCanFork: boolean },
): TranscriptActionMeta {
  const { hasMoreOlder, inTurn, threadCanFork } = opts;
  const firstTurnBoundaryIndex = transcriptItems.findIndex((item) => isTurnBoundary(item));
  const showBar = new Array<boolean>(transcriptItems.length).fill(false);
  const canForkRow = new Array<boolean>(transcriptItems.length).fill(false);
  let lastCompletedAssistantIndex = -1;

  let seenUserAfter = false;
  let seenWorkBeforeNextUser = false;
  for (let i = transcriptItems.length - 1; i >= 0; i -= 1) {
    const item = transcriptItems[i]!;
    if (item.kind === 'user') {
      showBar[i] = true;
      const isFirstSessionUser = !hasMoreOlder && i === firstTurnBoundaryIndex;
      canForkRow[i] =
        threadCanFork &&
        Boolean(item.clientId) &&
        !isFirstSessionUser &&
        item.delivery !== 'steer';
      if (isTurnBoundary(item)) {
        seenUserAfter = true;
        seenWorkBeforeNextUser = false;
      }
      continue;
    }
    if (isTurnBoundary(item)) {
      seenUserAfter = true;
      seenWorkBeforeNextUser = false;
      continue;
    }
    if (item.kind === 'activity') {
      seenWorkBeforeNextUser = true;
      continue;
    }
    if (item.kind === 'assistant') {
      if (
        !item.isLive &&
        !item.failedAttempt &&
        (seenUserAfter || !inTurn) &&
        !seenWorkBeforeNextUser
      ) {
        showBar[i] = true;
        canForkRow[i] = threadCanFork && Boolean(item.clientId);
        if (lastCompletedAssistantIndex === -1) {
          lastCompletedAssistantIndex = i;
        }
      }
      seenWorkBeforeNextUser = true;
    }
  }

  let growingAssistantIndex = -1;
  if (inTurn) {
    for (let i = transcriptItems.length - 1; i >= 0; i -= 1) {
      const item = transcriptItems[i]!;
      if (item.kind === 'assistant') {
        if (!item.failedAttempt) growingAssistantIndex = i;
        break;
      }
      if (isTurnBoundary(item)) break;
    }
  }

  return { showBar, canForkRow, lastCompletedAssistantIndex, growingAssistantIndex };
}

export function useThreadTabStrip({
  activeThreadId,
  featureTabs,
  activeFeatureTabId,
  onSelectTab,
}: {
  activeThreadId: string;
  featureTabs: readonly ThreadFeatureTab[];
  activeFeatureTabId: string | undefined;
  onSelectTab: (tabId: string) => void;
}) {
  const tablistRef = useRef<HTMLDivElement | null>(null);
  const tabButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const prevThreadIdRef = useRef<string>(activeThreadId);
  const prevFeatureTabIdsRef = useRef<readonly string[]>(featureTabs.map((t) => t.id));
  const tablistHadFocusRef = useRef(false);

  useEffect(() => {
    const sameThread = prevThreadIdRef.current === activeThreadId;
    prevThreadIdRef.current = activeThreadId;
    const prevIds = prevFeatureTabIdsRef.current;
    const nextIds = featureTabs.map((t) => t.id);
    prevFeatureTabIdsRef.current = nextIds;
    if (!sameThread) return;
    const removedAny = prevIds.some((id) => !nextIds.includes(id));
    if (!removedAny || !tablistHadFocusRef.current) return;
    const activeEl = document.activeElement;
    if (activeEl && activeEl !== document.body && !tablistRef.current?.contains(activeEl)) {
      tablistHadFocusRef.current = false;
      return;
    }
    const targetId = activeFeatureTabId ?? THREAD_CHAT_TAB_ID;
    tabButtonRefs.current.get(targetId)?.focus();
  }, [activeThreadId, featureTabs, activeFeatureTabId]);

  useEffect(() => {
    const strip = tablistRef.current;
    const tab = tabButtonRefs.current.get(activeFeatureTabId ?? THREAD_CHAT_TAB_ID)?.parentElement;
    if (!strip || !tab) return;
    const reveal = () => {
      const stripBox = strip.getBoundingClientRect();
      const tabBox = tab.getBoundingClientRect();
      const margin = 28;
      if (tabBox.left < stripBox.left + margin) {
        strip.scrollLeft -= stripBox.left + margin - tabBox.left;
      } else if (tabBox.right > stripBox.right - margin) {
        strip.scrollLeft += tabBox.right - (stripBox.right - margin);
      }
    };
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    observer.observe(tab);
    return () => observer.disconnect();
  }, [activeThreadId, activeFeatureTabId]);

  const tabOrderIds = useMemo(
    () => [THREAD_CHAT_TAB_ID, ...featureTabs.map((tab) => tab.id)],
    [featureTabs],
  );
  const tabStrip = useHorizontalScrollStrip<HTMLDivElement>(tabOrderIds.join('\n'));
  const handleTabKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLButtonElement>, currentId: string) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const idx = tabOrderIds.indexOf(currentId);
      if (idx < 0) return;
      let nextIdx: number | null = null;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabOrderIds.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabOrderIds.length) % tabOrderIds.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabOrderIds.length - 1;
      if (nextIdx === null) return;
      e.preventDefault();
      const nextId = tabOrderIds[nextIdx]!;
      onSelectTab(nextId);
      tabButtonRefs.current.get(nextId)?.focus();
    },
    [onSelectTab, tabOrderIds],
  );

  return {
    tablistRef,
    tabButtonRefs,
    tablistHadFocusRef,
    tabStrip,
    handleTabKeyDown,
  };
}

export interface UseThreadTranscriptHelpersParams {
  accountScope: string;
  activeThread: UnifiedThread;
  activeThreadIdRef: MutableRefObject<string>;
  activeTabId: string;
  mountedRef: MutableRefObject<boolean>;
  composerRef: MutableRefObject<MarkdownComposerHandle | null>;
  scroll: ReturnType<typeof useThreadScrollPagination>;
  modelQueue: ReturnType<typeof useThreadModelSwitchQueue>;
  acceptsInput: boolean;
  creationPending: boolean;
  isStreaming: boolean;
  inTurn: boolean;
  hasMoreOlder: boolean;
  threadCanFork: boolean;
  transcriptItems: readonly TranscriptItem[];
  covered: boolean;
  panelCovered: boolean;
  chatHidden: boolean;
  lightboxImage: LightboxImageTarget | null;
  setLightboxImage: Dispatch<SetStateAction<LightboxImageTarget | null>>;
  filePreview: FilePreviewTarget | null;
  setFilePreview: Dispatch<SetStateAction<FilePreviewTarget | null>>;
  executorDevice: RunnerDevice | null;
  executorPresence: string;
  knownDevices: readonly RunnerDevice[];
  legacyTransportConfirmed: boolean;
  agentNetPromptDismissed: boolean;
  onSend: ThreadViewProps['onSend'];
  beginSendDispatch?: (threadId: string) => void;
  endSendDispatch?: (threadId: string) => void;
  onOpenFeatureTab?: (tab: ThreadFeatureTab) => void;
  onForkMessage?: ThreadViewProps['onForkMessage'];
  onDeleteMessage?: ThreadViewProps['onDeleteMessage'];
  onOpenMessageSender?: ThreadViewProps['onOpenMessageSender'];
  onToast?: ThreadViewProps['onToast'];
  t: (key: MessageKey) => string;
  tRef: MutableRefObject<(key: MessageKey) => string>;
}

export function useThreadTranscriptHelpers({
  accountScope,
  activeThread,
  activeThreadIdRef,
  activeTabId,
  mountedRef,
  composerRef,
  scroll,
  modelQueue,
  acceptsInput,
  creationPending,
  isStreaming,
  inTurn,
  hasMoreOlder,
  threadCanFork,
  transcriptItems,
  covered,
  panelCovered,
  chatHidden,
  lightboxImage,
  setLightboxImage,
  filePreview,
  setFilePreview,
  executorDevice,
  executorPresence,
  knownDevices,
  legacyTransportConfirmed,
  agentNetPromptDismissed,
  onSend,
  beginSendDispatch,
  endSendDispatch,
  onOpenFeatureTab,
  onForkMessage,
  onDeleteMessage,
  onOpenMessageSender,
  onToast,
  t,
  tRef,
}: UseThreadTranscriptHelpersParams) {
  const { nearBottomRef, scrollToBottom } = scroll;
  const {
    inFlightModelSwitchThreadsRef,
    queuedModelSwitchesRef,
    hasPendingModelSwitch,
    inFlightPermissionSwitchThreadsRef,
    queuedPermissionSwitchesRef,
    switchingModel,
    switchingPermission,
  } = modelQueue;
  const activeThreadRef = useRef(activeThread);
  activeThreadRef.current = activeThread;
  const onForkMessageRef = useRef(onForkMessage);
  onForkMessageRef.current = onForkMessage;
  const onDeleteMessageRef = useRef(onDeleteMessage);
  onDeleteMessageRef.current = onDeleteMessage;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const handleForkAtMessage = useCallback((messageClientId: string, draftText?: string) => {
    onForkMessageRef.current?.(activeThreadRef.current, messageClientId, draftText);
  }, []);

  const handleDeleteAtMessage = useCallback((messageClientId: string) => {
    onDeleteMessageRef.current?.(activeThreadRef.current, messageClientId);
  }, []);

  const onOpenMessageSenderRef = useRef(onOpenMessageSender);
  onOpenMessageSenderRef.current = onOpenMessageSender;
  const handleOpenSender = useCallback((sender: MessageSender) => {
    onOpenMessageSenderRef.current?.(activeThreadRef.current, sender);
  }, []);

  const handleReplyToSelection = useCallback(
    (markdown: string) => composerRef.current?.insertQuote(markdown) ?? false,
    [composerRef],
  );

  const handleSelectionCopied = useCallback(
    (kind: 'markdown' | 'styled', ok: boolean) => {
      onToastRef.current?.(
        tRef.current(
          !ok
            ? 'selection.copyFailed'
            : kind === 'styled'
              ? 'selection.copiedStyled'
              : 'selection.copiedMarkdown',
        ),
        ok ? 'info' : 'error',
      );
    },
    [tRef],
  );

  const handleMessageLinkCopied = useCallback(
    (ok: boolean) => {
      onToastRef.current?.(
        tRef.current(ok ? 'messageActionBar.linkCopied' : 'messageActionBar.copyLinkFailed'),
        ok ? 'info' : 'error',
      );
    },
    [tRef],
  );

  const onOpenFeatureTabRef = useRef(onOpenFeatureTab);
  onOpenFeatureTabRef.current = onOpenFeatureTab;
  const handleOpenFile = useCallback(
    (target: FilePreviewTarget) => {
      if (target.kind !== 'image') {
        if (onOpenFeatureTabRef.current) {
          onOpenFeatureTabRef.current(fileTabForTarget(target, Date.now()));
        } else {
          setFilePreview(target);
        }
        return;
      }
      const thread = activeThreadRef.current;
      setLightboxImage({
        url: target.fetchUrl,
        name: target.fileName,
        executorId: thread.executorId,
        executorOnline: thread.executorOnline,
        isLocalPreview: false,
      });
    },
    [setFilePreview, setLightboxImage],
  );

  const chatInFrontRef = useRef(false);
  chatInFrontRef.current = !covered && !panelCovered && !chatHidden && !lightboxImage && !filePreview;
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const handleOpenSettingsLink = useMemo(
    () =>
      createSettingsLinkOpener({
        mounted: () => mountedRef.current,
        inFront: () => chatInFrontRef.current,
        thread: () => activeThreadRef.current,
        activeTabId: () => activeTabIdRef.current,
        navigate: (target) => api.navigateDeviceSettings(target),
        showRemoteDesktop: () => {
          const openTab = onOpenFeatureTabRef.current;
          openTab?.({ id: 'remote-desktop', kind: 'remote-desktop' });
          return Boolean(openTab);
        },
        notify: (outcome) =>
          onToastRef.current?.(
            tRef.current(
              outcome === 'unavailable' ? 'settingsLink.unavailable' : 'settingsLink.opened',
            ),
            outcome === 'unavailable' ? 'error' : 'info',
          ),
      }),
    [mountedRef, tRef],
  );

  const [openingAgentNetSettings, setOpeningAgentNetSettings] = useState(false);
  const agentNetSettingsSeqRef = useRef(0);
  useEffect(() => {
    agentNetSettingsSeqRef.current += 1;
    setOpeningAgentNetSettings(false);
  }, [activeThread.id, activeThread.executorId]);
  const legacyAgentNetPromptMode =
    activeThread.executorOnline && executorPresence !== 'checking'
      ? resolveAgentNetPromptMode(executorDevice, legacyTransportConfirmed)
      : 'hidden';
  const agentNetSettingsTarget =
    legacyAgentNetPromptMode === 'enable' &&
    executorDevice &&
    canOpenAgentNetSettings(executorDevice, legacyTransportConfirmed)
      ? buildAgentNetSettingsTarget(executorDevice.deviceId)
      : null;
  const handleOpenAgentNetSettings = useCallback((): Promise<void> => {
    if (!agentNetSettingsTarget || openingAgentNetSettings) return Promise.resolve();
    const seq = ++agentNetSettingsSeqRef.current;
    setOpeningAgentNetSettings(true);
    return handleOpenSettingsLink(agentNetSettingsTarget)
      .then(() => undefined)
      .finally(() => {
      if (mountedRef.current && agentNetSettingsSeqRef.current === seq) {
        setOpeningAgentNetSettings(false);
      }
    });
  }, [agentNetSettingsTarget, handleOpenSettingsLink, mountedRef, openingAgentNetSettings]);
  const showLegacyAgentNetBanner =
    legacyAgentNetPromptMode !== 'hidden' && !agentNetPromptDismissed;

  const transcriptActionMeta = useMemo<TranscriptActionMeta>(
    () => computeTranscriptActionMeta(transcriptItems, { hasMoreOlder, inTurn, threadCanFork }),
    [transcriptItems, hasMoreOlder, inTurn, threadCanFork],
  );

  const answerSendRef = useRef<NonNullable<RichAnswerHost['send']>>(async () => false);
  answerSendRef.current = async (text, receiptKey) => {
    const threadId = activeThread.id;
    if (
      inFlightModelSwitchThreadsRef.current.has(threadId) ||
      queuedModelSwitchesRef.current.has(threadId) ||
      hasPendingModelSwitch?.(threadId) ||
      inFlightPermissionSwitchThreadsRef.current.has(threadId) ||
      queuedPermissionSwitchesRef.current.has(threadId)
    ) {
      return false;
    }
    const stillSignedIn = richAnswerStillSignedIn();
    const clientId = claimRichAnswerSendId(receiptKey, text, randomUuid);
    beginSendDispatch?.(threadId);
    try {
      await onSend(text, isStreaming ? 'enqueue' : 'send', undefined, {
        clientId,
        slashCommandRanges: [],
      });
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === INPUT_RETAINED_UNSENT_ERROR_CODE) {
        releaseRichAnswerSendId(receiptKey);
      }
      return false;
    } finally {
      endSendDispatch?.(threadId);
    }
    if (!stillSignedIn()) return false;
    releaseRichAnswerSendId(receiptKey);
    if (mountedRef.current && activeThreadIdRef.current === threadId) {
      nearBottomRef.current = true;
      scrollToBottom('auto');
    }
    return true;
  };

  const answerCallRef = useRef<NonNullable<RichAnswerHost['callPlugin']>>(async () => ({
    ok: false,
    message: '',
  }));
  answerCallRef.current = async (request, receiptKey) => {
    try {
      const outcome = await api.callAnswerPlugin(activeThread.id, request, receiptKey);
      if ('unconfirmed' in outcome) return { ok: false, message: t('richAnswer.callUnconfirmed') };
      return outcome;
    } catch (err) {
      if (isDeviceMissingChannelError(err)) {
        return { ok: false, message: t('richAnswer.callNeedsDesktopUpdate') };
      }
      throw err;
    }
  };

  const answerCanSend =
    acceptsInput && !creationPending && !switchingModel && !switchingPermission;
  const answerHost = useMemo<RichAnswerHost>(
    () => ({
      stateScope: `${accountScope}:${activeThread.executorId}:${activeThread.id}`,
      send: answerCanSend ? (text, receiptKey) => answerSendRef.current(text, receiptKey) : null,
      callPlugin:
        answerCanSend && !activeThread.remoteHostId
          ? (request, receiptKey) => answerCallRef.current(request, receiptKey)
          : null,
    }),
    [
      accountScope,
      activeThread.executorId,
      activeThread.id,
      activeThread.remoteHostId,
      answerCanSend,
    ],
  );

  const routeDeviceName = useCallback(
    (deviceId: string) => knownDevices.find((device) => device.deviceId === deviceId)?.name || null,
    [knownDevices],
  );

  return {
    handleForkAtMessage,
    handleDeleteAtMessage,
    handleOpenSender,
    handleReplyToSelection,
    handleSelectionCopied,
    handleMessageLinkCopied,
    handleOpenFile,
    handleOpenSettingsLink,
    openingAgentNetSettings,
    legacyAgentNetPromptMode,
    agentNetSettingsTarget,
    handleOpenAgentNetSettings,
    showLegacyAgentNetBanner,
    transcriptActionMeta,
    answerHost,
    routeDeviceName,
  };
}
