import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import {
  Archive,
  Check,
  CircleMinus,
  CircleX,
  Clock,
  Cpu,
  ExternalLink,
  GitBranch,
  Mail,
  Settings,
  X,
} from 'lucide-react';
import {
  isScopedPeer,
  type PluginModelPickerRequest,
  type PluginModelSelection,
  type PluginNativeIntent,
  type PluginPageConfirm,
} from '@cindy/device-link';
import {
  prStatusItemKeys,
  type PrStatusItemKey,
  type PrStatusItemTone,
  type PrStatusKind,
} from '@cindy/maker-shared';
import {
  GHOST_CARD_PENDING_LEGACY_MS,
  ghostCardPendingNotice,
  normalizeGhostCardPendingLabel,
  resolveGhostCardBusy,
  shouldReleaseGhostCardLocalClick,
  type GhostCardLocalClick,
} from '@cindy/maker-shared/ghost-card-action';
import {
  mailCardStatus,
  mailSendRemainingFraction,
  parseGhostCardSessionLink,
  type MailCardData,
} from '@cindy/maker-shared/ghost-card-form';
import { api } from '../../api';
import { sanitizeAttachmentFilename } from '../../attachments';
import { usePluginResultCard } from '../../ghostCards/useGhostCard';
import { msUntilNextSecondBoundary, useDocumentVisible } from '../../useDocumentVisible';
import { useI18n, type MessageKey } from '../../i18n';
import {
  ArchivedThreadLookupContext,
  BuddyLookupContext,
  sessionDeepLinkHref,
} from '../../messageLinks';
import { copyTextToClipboard } from '../../threadContextMenuModel';
import { ActionModal } from '../ActionModal';
import type { LightboxImageTarget } from '../ComposerAttachments';
import { MarkdownProse, type MarkdownMediaContext } from '../MarkdownProse';
import { NaraLink, useInternalLinkNavigator } from '../NaraLink';
import { resolveInternalNaraLink } from '../../router';
import { PrGlyph } from '../PrGlyph';
import { GhostCardForm, MAIL_ATTACHMENT_MAX_BYTES } from './GhostCardForm';
import type {
  GhostCardDraftCommitHandler,
  GhostCardDraftCommitMode,
} from './GhostCardRecipients';
import {
  allocateGhostCardFormViewId,
  getOrCreateGhostCardFormSession,
  retireGhostCardFormSession,
  type GhostCardFormSession,
  type GhostCardFormSessionSnapshot,
} from './ghostCardFormStore';
import {
  createGhostCardLeaseController,
  GhostCardDispatchCancelledError,
  type GhostCardLeaseController,
} from './ghostCardLease';
import {
  findCardTitleLink,
  ghostCardPlainText,
  linkHost,
  parseGhostCardActionsData,
  type ParsedGhostCardActions,
  type PrStatusSlot,
  type StructuredAction,
} from './ghostCardParser';
import {
  GhostCardConfirmModal,
  GhostCardModelPickerModal,
  GhostCardPolledModelPicker,
  GhostCardPromptModal,
} from './GhostCardPopovers';
import { MailCardView } from './MailCardView';
import {
  CardActionControl,
  PluginStructuredCard,
  hasVisibleStructuredBusyAction,
} from './PluginStructuredCard';

const EMPTY_FORM_SNAPSHOT: GhostCardFormSessionSnapshot = {
  formKey: '',
  values: {},
  syncError: false,
  changePending: false,
  attachPending: false,
  unconfirmedChange: false,
  submitBlocked: false,
  inFlightClick: null,
  localClick: null,
};

export type GhostCardCloseFlushResult = 'ok' | 'blocked' | 'sync_failed';

export interface PluginCardActionsProps {
  data: unknown;
  deviceId: string;
  sessionId: string;
  callId: string;
  accountScope?: string;
  online: boolean;
  visible: boolean;
  expanded?: boolean;
  fallbackText?: string;
  hasExternalBody?: boolean;
  mediaContext?: MarkdownMediaContext;
  flushHandleRef?: MutableRefObject<(() => Promise<GhostCardCloseFlushResult>) | null>;
  onPreviewImage?: (target: LightboxImageTarget) => void;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
  onRevalidate?: () => void;
  onInteractionStateChange?: (state: { keepMounted: boolean; visible: boolean }) => void;
  renderFormExtension?: (parsed: ParsedGhostCardActions) => ReactNode;
  renderMailExtension?: (parsed: ParsedGhostCardActions) => ReactNode;
}

const PR_ITEM_LABEL_KEYS: Readonly<Record<PrStatusItemKey, MessageKey>> = {
  merged: 'thread.pr.headline.merged',
  closed: 'thread.pr.headline.closed',
  draft: 'thread.pr.headline.draft',
  mergeConflict: 'thread.pr.headline.conflict',
  mergeBehind: 'thread.pr.headline.behind',
  checksFailed: 'thread.pr.checks.failed',
  checksPending: 'thread.pr.checks.running',
  checksPassed: 'thread.pr.checks.passed',
  checksSkipped: 'thread.pr.checks.skipped',
  mergeChanges: 'thread.pr.headline.changesRequested',
  mergeApproval: 'thread.pr.headline.reviewRequired',
  mergeReady: 'thread.pr.headline.ready',
  mergeWaiting: 'thread.pr.headline.open',
  threadsOpen: 'ghostCard.pr.comments',
  threadsNone: 'ghostCard.pr.noComments',
};

function badgeToneClass(tone: PrStatusItemTone): string {
  if (tone === 'good') return 'is-tone-good';
  if (tone === 'bad') return 'is-tone-bad';
  if (tone === 'wait') return 'is-tone-wait';
  return 'is-tone-muted';
}

function PrStatusRow({ slot }: { slot: PrStatusSlot }) {
  const { t, tp } = useI18n();
  if (!slot.status) {
    if (slot.fallback.length === 0) return null;
    return (
      <div className="nara-gcard-pr-badges">
        {slot.fallback.map((label, idx) => (
          <span key={`${idx}:${label}`} className="nara-gcard-badge is-tone-muted">
            {label}
          </span>
        ))}
      </div>
    );
  }
  const entries = prStatusItemKeys(slot.status);
  if (entries.length === 0) return null;
  return (
    <div className="nara-gcard-pr-badges">
      {entries.map(({ tone, key, count }) => {
        const isThreadCount = key === 'threadsOpen';
        const label = isThreadCount
          ? tp(
              count ?? 1,
              'thread.pr.headline.threadsOpenOne',
              'thread.pr.headline.threadsOpenMany',
            )
          : t(PR_ITEM_LABEL_KEYS[key]);
        const icon =
          key === 'checksFailed' ? (
            <CircleX size={11} strokeWidth={2} aria-hidden="true" />
          ) : key === 'checksPending' ? (
            <Clock size={11} strokeWidth={2} aria-hidden="true" />
          ) : key === 'checksPassed' ? (
            <Check size={11} strokeWidth={2.2} aria-hidden="true" />
          ) : key === 'checksSkipped' ? (
            <CircleMinus size={11} strokeWidth={2} aria-hidden="true" />
          ) : null;
        const pendingCheck = key === 'checksPending';
        return (
          <span
            key={key}
            className={`nara-gcard-badge ${badgeToneClass(tone)} ${pendingCheck ? 'is-pending' : ''}`}
          >
            {icon}
            {!isThreadCount && count !== undefined && (
              <span className="nara-gcard-badge-count">{count}</span>
            )}
            <span>{label}</span>
          </span>
        );
      })}
    </div>
  );
}

function readMailField(mail: MailCardData, name: string): string {
  return mail.fields.find((field) => field.name === name)?.value?.trim() ?? '';
}

function isModelPickerAction(action: StructuredAction): boolean {
  return Boolean(action.modelSelect || action.clearAction || action.id === 'prset:modelPick');
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '0.0.0.0' ||
    normalized === '::1' ||
    normalized === '[::1]' ||
    normalized.endsWith('.localhost')
  );
}

function resolvePrState(
  slots: readonly PrStatusSlot[],
  items: readonly StructuredAction[],
): PrStatusKind | null {
  for (const slot of slots) {
    if (slot.status) return slot.status.status;
  }
  for (const item of items) {
    if (item.prState) return item.prState;
  }
  return null;
}

function isMailActionAllowedWhileReadOnly(
  mail: MailCardData | null | undefined,
  history: boolean,
  actionId: string,
): boolean {
  if (!mail || history) return false;
  if (mail.state === 'sent' && actionId === `mail:continue:${mail.key}`) return true;
  if (
    mail.pendingSend &&
    (actionId === `mail:cancel:${mail.key}` || actionId === `mail:now:${mail.key}`)
  ) {
    return true;
  }
  if (mail.state === 'sending' && Boolean(mail.cancelLabel) && actionId === `mail:cancel:${mail.key}`) {
    return true;
  }
  return false;
}

function hasCardActionId(parsed: ParsedGhostCardActions, actionId: string): boolean {
  return parsed.items.some(
    (item) =>
      (!item.url && item.id === actionId && !item.disabled) ||
      (!item.disabled &&
        item.clearAction &&
        !item.clearAction.selected &&
        item.clearAction.id === actionId),
  );
}

function isCardActionStillAvailable(
  parsed: ParsedGhostCardActions | null,
  historyMail: boolean,
  mailReadOnly: boolean,
  action: StructuredAction,
): boolean {
  if (!parsed) return false;
  if (mailReadOnly && !isMailActionAllowedWhileReadOnly(parsed.mail ?? null, historyMail, action.id)) {
    return false;
  }
  if (parsed.mail && !historyMail && action.id === `mail:attach:${parsed.mail.key}`) {
    return Boolean(parsed.mailUpload) && !mailReadOnly;
  }
  return hasCardActionId(parsed, action.id);
}

function EnlargedMailCardModal({
  deviceId,
  sessionId,
  callId,
  accountScope,
  online,
  fallbackData,
  mediaContext,
  onPreviewImage,
  onToast,
  onRevalidateParent,
  onClose,
}: {
  deviceId: string;
  sessionId: string;
  callId: string;
  accountScope?: string;
  online: boolean;
  fallbackData: unknown;
  mediaContext?: MarkdownMediaContext;
  onPreviewImage?: (target: LightboxImageTarget) => void;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
  onRevalidateParent?: () => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const titleId = useId();
  const openedAtRef = useRef<number | null>(null);
  if (openedAtRef.current === null) {
    openedAtRef.current = Date.now();
  }
  const flushHandleRef = useRef<(() => Promise<GhostCardCloseFlushResult>) | null>(null);
  const closingRef = useRef(false);
  const [closing, setClosing] = useState(false);
  const card = usePluginResultCard({
    deviceId,
    sessionId,
    callId,
    accountScope,
    online,
    visible: true,
    locale,
    includeSpawnCards: false,
    followMailReplacement: true,
  });
  const revalidateRef = useRef(card.revalidate);
  revalidateRef.current = card.revalidate;
  const onRevalidateParentRef = useRef(onRevalidateParent);
  onRevalidateParentRef.current = onRevalidateParent;
  const actionsBlock = card.blocks?.find((block) => block.primitive === 'plugin-card-actions');
  const revalidatedStaleOnOpenRef = useRef(false);
  useEffect(() => {
    if (!online || revalidatedStaleOnOpenRef.current) return;
    if (
      card.updatedAt !== undefined &&
      card.updatedAt > 0 &&
      card.updatedAt < openedAtRef.current! &&
      !card.loading
    ) {
      revalidatedStaleOnOpenRef.current = true;
      revalidateRef.current();
    }
  }, [card.loading, card.updatedAt, online]);
  const hadReplacementRef = useRef(false);
  const useFollowData = Boolean(
    actionsBlock && card.resolvedCallId && card.resolvedCallId !== callId,
  );
  if (useFollowData || card.replacementPending) {
    hadReplacementRef.current = true;
  }
  const blockFallback = Boolean(
    card.replacementPending || (hadReplacementRef.current && !actionsBlock),
  );
  const useFetchedData = Boolean(
    actionsBlock && (useFollowData || hadReplacementRef.current),
  );
  const activeData = useFetchedData && actionsBlock ? actionsBlock.data : fallbackData;
  const activeCallId = useFetchedData ? card.resolvedCallId : callId;
  const handleRevalidate = useCallback(() => {
    onRevalidateParentRef.current?.();
    revalidateRef.current();
  }, []);

  const handleClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    const flush = flushHandleRef.current;
    if (!flush) {
      onClose();
      return;
    }
    void flush()
      .then((result) => {
        if (result === 'blocked') {
          closingRef.current = false;
          setClosing(false);
          return;
        }
        if (result === 'sync_failed') {
          onToast?.(t('ghostCard.formSyncFailed'), 'error');
        }
        onClose();
      })
      .catch(() => {
        onToast?.(t('ghostCard.formSyncFailed'), 'error');
        onClose();
      });
  }, [onClose, onToast, t]);

  return (
    <ActionModal
      title={t('ghostCard.mailPreview')}
      titleId={titleId}
      className="nara-gcard-mail-modal"
      closeLabel={t('ghostCard.close')}
      closeTitle={t('ghostCard.close')}
      closeDisabled={closing}
      closeOnBackdrop={false}
      preserveFocusOnClose
      onClose={handleClose}
    >
      <div className="nara-gcard-mail-modal-body">
        {blockFallback ? (
          <div className="nara-gcard-pending-bar" role="status" aria-live="polite">
            {!card.unavailable && (
              <span className="nara-gcard-breathe-dot is-tone-running" aria-hidden="true" />
            )}
            <span>
              {card.unavailable ? t('ghostCard.mailUpdated') : t('ghostCard.actionSlow')}
            </span>
          </div>
        ) : (
          <PluginCardActions
            data={activeData}
            deviceId={deviceId}
            sessionId={sessionId}
            callId={activeCallId}
            accountScope={accountScope}
            online={online}
            visible
            expanded
            flushHandleRef={flushHandleRef}
            mediaContext={mediaContext}
            onPreviewImage={onPreviewImage}
            onToast={onToast}
            onRevalidate={handleRevalidate}
          />
        )}
      </div>
    </ActionModal>
  );
}

export function PluginCardActions({
  data,
  deviceId,
  sessionId,
  callId,
  accountScope,
  online,
  visible,
  expanded = false,
  fallbackText,
  hasExternalBody = false,
  mediaContext,
  flushHandleRef,
  onPreviewImage,
  onToast,
  onRevalidate,
  onInteractionStateChange,
  renderFormExtension,
  renderMailExtension,
}: PluginCardActionsProps) {
  const { t } = useI18n();
  const parsed = useMemo(() => parseGhostCardActionsData(data), [data]);
  const isArchivedThread = useContext(ArchivedThreadLookupContext);
  const buddies = useContext(BuddyLookupContext);
  const navigateInternal = useInternalLinkNavigator();
  const navigateInternalRef = useRef(navigateInternal);
  navigateInternalRef.current = navigateInternal;
  const isArchivedThreadRef = useRef(isArchivedThread);
  isArchivedThreadRef.current = isArchivedThread;
  const buddiesRef = useRef(buddies);
  buddiesRef.current = buddies;
  const tRef = useRef(t);
  tRef.current = t;

  const [localClick, setLocalClick] = useState<GhostCardLocalClick | null>(null);
  const [inFlightClick, setInFlightClick] = useState<GhostCardLocalClick | null>(null);
  const [leaseActive, setLeaseActive] = useState(false);
  const [confirmRequest, setConfirmRequest] = useState<PluginPageConfirm | null>(null);
  const [polledModelPicker, setPolledModelPicker] = useState<PluginModelPickerRequest | null>(null);
  const [previewLinkIntents, setPreviewLinkIntents] = useState<
    Array<{ id: string; url: string; host: string }>
  >([]);
  const [promptModal, setPromptModal] = useState<{
    action: StructuredAction;
    revision: string;
  } | null>(null);
  const [modelModal, setModelModal] = useState<{
    action: StructuredAction;
    revision: string;
  } | null>(null);
  const [modalBusy, setModalBusy] = useState(false);
  const [countdownNow, setCountdownNow] = useState(() => Date.now());
  const expiredCountdownKeyRef = useRef<string | null>(null);
  const documentVisible = useDocumentVisible();
  const [enlargedMailOpen, setEnlargedMailOpen] = useState(false);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const [formSubmitBlocked, setFormSubmitBlocked] = useState(false);
  const formSubmitBlockedRef = useRef(false);

  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const onRevalidateRef = useRef(onRevalidate);
  onRevalidateRef.current = onRevalidate;
  const onInteractionStateChangeRef = useRef(onInteractionStateChange);
  onInteractionStateChangeRef.current = onInteractionStateChange;
  const leaseRef = useRef<GhostCardLeaseController | null>(null);
  const inFlightClickRef = useRef<GhostCardLocalClick | null>(null);
  const inFlightActionPromiseRef = useRef<Promise<boolean> | null>(null);
  const promptDraftsRef = useRef<Map<string, string>>(new Map());
  const mountedRef = useRef(true);
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const uploadAbortRef = useRef<AbortController | null>(null);
  const commitDraftHandlersRef = useRef(new Set<GhostCardDraftCommitHandler>());
  const registerCommitDraft = useCallback((fn: GhostCardDraftCommitHandler) => {
    commitDraftHandlersRef.current.add(fn);
    return () => {
      commitDraftHandlersRef.current.delete(fn);
    };
  }, []);
  const commitPendingDrafts = useCallback((mode: GhostCardDraftCommitMode): boolean => {
    const invalidFocusTargets: HTMLElement[] = [];
    let allValid = true;
    for (const commitDraft of [...commitDraftHandlersRef.current]) {
      const outcome = commitDraft(mode);
      if (!outcome.ok) {
        allValid = false;
        if (outcome.focusEl) invalidFocusTargets.push(outcome.focusEl);
      }
    }
    if (!allValid && invalidFocusTargets.length > 0) {
      const active = document.activeElement as HTMLElement | null;
      if (!active || !invalidFocusTargets.includes(active)) {
        invalidFocusTargets[0]!.focus();
      }
    }
    return allValid;
  }, []);

  const parsedRef = useRef(parsed);
  parsedRef.current = parsed;
  const pluginId = parsed?.pluginId;
  const revision = parsed?.revision ?? '';
  const pending = parsed?.pending;
  const revisionRef = useRef(revision);
  revisionRef.current = revision;
  const pendingRef = useRef(pending);
  pendingRef.current = pending;

  const historyMail = Boolean(parsed?.legacyMail || parsed?.mail?.supersededBy);
  const mailReadOnly = Boolean(
    historyMail ||
      (parsed?.mail &&
        ['sent', 'sending', 'unconfirmed', 'deleting', 'deleted'].includes(parsed.mail.state)),
  );
  const mailReadOnlyRef = useRef(mailReadOnly);
  mailReadOnlyRef.current = mailReadOnly;
  const formRetired = Boolean(
    historyMail || (parsed?.mail && (parsed.mail.state === 'sent' || parsed.mail.state === 'deleted')),
  );
  const effectiveFormFields = useMemo(
    () => (parsed?.form?.length ? parsed.form : (parsed?.mail?.fields ?? null)),
    [parsed?.form, parsed?.mail?.fields],
  );
  const incomingFormValues = useMemo(
    () =>
      Object.fromEntries(
        (effectiveFormFields ?? []).map((field) => [field.name, field.value]),
      ) as Record<string, string>,
    [effectiveFormFields],
  );
  const incomingFormSignature = useMemo(
    () => JSON.stringify(incomingFormValues),
    [incomingFormValues],
  );
  const formSchemaKey = useMemo(
    () =>
      parsed?.changeAction ??
      JSON.stringify(
        (effectiveFormFields ?? []).map((field) => ({
          name: field.name,
          kind: field.kind ?? '',
          multiline: Boolean(field.multiline),
          collapsed: Boolean(field.collapsed),
        })),
      ),
    [effectiveFormFields, parsed?.changeAction],
  );
  const formKey = `${callId}\0${formSchemaKey}`;
  const deliveryScope = useMemo(
    () => JSON.stringify([deviceId, sessionId]),
    [deviceId, sessionId],
  );
  const hasFormSession = Boolean(
    effectiveFormFields?.length || parsed?.changeAction || parsed?.mail,
  );
  const hasFormSessionRef = useRef(hasFormSession);
  hasFormSessionRef.current = hasFormSession;
  const parsedPresentRef = useRef(Boolean(parsed));
  parsedPresentRef.current = Boolean(parsed);
  const formSession = useMemo<GhostCardFormSession | null>(
    () =>
      hasFormSession
        ? getOrCreateGhostCardFormSession({
            deviceId,
            sessionId,
            callId,
            deliveryScope,
          })
        : null,
    [callId, deliveryScope, deviceId, hasFormSession, sessionId],
  );
  const formSessionRef = useRef<GhostCardFormSession | null>(formSession);
  formSessionRef.current = formSession;

  const subscribeFormSession = useCallback(
    (listener: () => void) => (formSession ? formSession.subscribe(listener) : () => undefined),
    [formSession],
  );
  const getFormSessionSnapshot = useCallback(
    () => (formSession ? formSession.getSnapshot() : EMPTY_FORM_SNAPSHOT),
    [formSession],
  );
  const formSessionSnapshot = useSyncExternalStore(
    subscribeFormSession,
    getFormSessionSnapshot,
    () => EMPTY_FORM_SNAPSHOT,
  );

  const formViewIdRef = useRef<number | null>(null);
  if (formViewIdRef.current === null) {
    formViewIdRef.current = allocateGhostCardFormViewId();
  }

  const formValues =
    formSession && formSessionSnapshot.formKey === formKey
      ? formSessionSnapshot.values
      : incomingFormValues;
  const formSyncError = Boolean(formSession && formSessionSnapshot.syncError);
  const formChangePending = Boolean(formSession && formSessionSnapshot.changePending);
  const sessionAttachPending = Boolean(formSession && formSessionSnapshot.attachPending);
  const effectiveFormSubmitBlocked =
    formSubmitBlocked || Boolean(formSession && formSessionSnapshot.submitBlocked);
  const handleFormSubmitBlockedChange = useCallback((blocked: boolean) => {
    formSubmitBlockedRef.current = blocked;
    setFormSubmitBlocked(blocked);
    formSessionRef.current?.setViewSubmitBlocked(formViewIdRef.current!, blocked);
  }, []);

  const latestFormValuesRef = useRef<Record<string, string>>(formValues);
  latestFormValuesRef.current = formValues;
  const formKeyRef = useRef(formKey);
  formKeyRef.current = formKey;
  const changeAction = parsed?.changeAction;
  const changeActionRef = useRef(changeAction);
  changeActionRef.current = changeAction;
  const parsedMailRef = useRef(parsed?.mail ?? null);
  parsedMailRef.current = parsed?.mail ?? null;
  const historyMailRef = useRef(historyMail);
  historyMailRef.current = historyMail;
  const hasWireFormRef = useRef(Boolean(parsed?.form?.length || parsed?.mail?.fields?.length));
  hasWireFormRef.current = Boolean(parsed?.form?.length || parsed?.mail?.fields?.length);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (mailReadOnly) {
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
      if (formSubmitBlockedRef.current) {
        formSubmitBlockedRef.current = false;
        setFormSubmitBlocked(false);
        formSessionRef.current?.setViewSubmitBlocked(formViewIdRef.current!, false);
      }
    }
  }, [mailReadOnly]);

  useEffect(() => {
    if (formSubmitBlockedRef.current) {
      formSubmitBlockedRef.current = false;
      setFormSubmitBlocked(false);
      formSessionRef.current?.setViewSubmitBlocked(formViewIdRef.current!, false);
    }
  }, [formKey]);

  useLayoutEffect(() => {
    if (!formSession) {
      if (parsedPresentRef.current) {
        retireGhostCardFormSession(deliveryScope, callId);
      }
      return;
    }
    const viewId = formViewIdRef.current!;
    formSession.attachView(viewId, {
      getLease: () => leaseRef.current,
      isOnline: () => onlineRef.current,
      isVisible: () =>
        visibleRef.current &&
        (typeof document === 'undefined' || document.visibilityState !== 'hidden'),
    });
    return () => {
      if (
        parsedPresentRef.current &&
        !hasFormSessionRef.current &&
        formSession.deliveryScope === deliveryScope &&
        formSession.callId === callId
      ) {
        formSession.retire();
      }
      formSession.detachView(viewId);
    };
  }, [callId, deliveryScope, formSession]);

  useLayoutEffect(() => {
    if (!formSession) return;
    formSession.syncHost({
      pluginId,
      formKey,
      changeAction,
      values: incomingFormValues,
      signature: incomingFormSignature,
      revision,
      online,
      readOnly: mailReadOnly,
      retired: formRetired,
    });
  }, [
    changeAction,
    formKey,
    formRetired,
    formSession,
    incomingFormSignature,
    incomingFormValues,
    mailReadOnly,
    online,
    pluginId,
    revision,
  ]);

  const flushPendingFormChange = useCallback((): Promise<boolean> => {
    const session = formSessionRef.current;
    return session ? session.flush() : Promise.resolve(true);
  }, []);

  const flushForClose = useCallback(async (): Promise<GhostCardCloseFlushResult> => {
    if (!commitPendingDrafts('close')) {
      return 'blocked';
    }
    const pendingAction = inFlightActionPromiseRef.current;
    const sessionOk = await flushPendingFormChange();
    if (pendingAction) {
      await pendingAction.catch(() => false);
    }
    return sessionOk ? 'ok' : 'sync_failed';
  }, [commitPendingDrafts, flushPendingFormChange]);

  useEffect(() => {
    if (!flushHandleRef) return;
    flushHandleRef.current = flushForClose;
    return () => {
      if (flushHandleRef.current === flushForClose) {
        flushHandleRef.current = null;
      }
    };
  }, [flushForClose, flushHandleRef]);

  const handleFormFieldChange = useCallback(
    (name: string, value: string, related?: Record<string, string>) => {
      const session = formSessionRef.current;
      if (!session) return;
      const next = { ...session.getValues(), ...related, [name]: value };
      latestFormValuesRef.current = next;
      const touched = related ? [name, ...Object.keys(related)] : [name];
      session.commitValues(next, false, touched);
    },
    [],
  );

  const handleFormValuesChange = useCallback((nextValues: Record<string, string>) => {
    latestFormValuesRef.current = nextValues;
    formSessionRef.current?.commitValues(nextValues, true);
  }, []);

  const isCardBusyRef = useRef(false);

  const handleOpenEnlargedMail = useCallback(() => {
    if (
      isCardBusyRef.current ||
      formSubmitBlockedRef.current ||
      formSessionRef.current?.isSubmitBlocked()
    ) {
      return;
    }
    setEnlargedMailOpen(true);
  }, []);

  useEffect(() => {
    if (!deviceId || !pluginId) return;
    const lease = createGhostCardLeaseController({
      deviceId,
      pluginId,
      callbacks: {
        onNotification: (text) => onToastRef.current?.(text, 'info'),
        onConfirm: (next) => setConfirmRequest(next),
        onModelPicker: (next) => setPolledModelPicker(next),
        onIntent: (intent: PluginNativeIntent) => {
          if (intent.kind === 'task') {
            void lease.ackIntent(intent.id);
            const href = !isScopedPeer(deviceId)
              ? sessionDeepLinkHref(
                  { sessionId: intent.taskId, deviceId: null, messageClientId: null },
                  deviceId,
                  isArchivedThreadRef.current,
                  undefined,
                  buddiesRef.current,
                )
              : null;
            const target = href ? resolveInternalNaraLink(href) : null;
            if (target && navigateInternalRef.current) {
              navigateInternalRef.current(target);
            } else {
              onToastRef.current?.(tRef.current('ghostCard.openInDesktop'), 'info');
            }
            return;
          }
          if (intent.kind === 'preview') {
            try {
              const parsedUrl = new URL(intent.url);
              if (
                (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:') &&
                !isLoopbackHostname(parsedUrl.hostname)
              ) {
                setPreviewLinkIntents((prev) =>
                  prev.some((entry) => entry.id === intent.id)
                    ? prev
                    : [...prev, { id: intent.id, url: parsedUrl.href, host: parsedUrl.host }],
                );
                return;
              }
            } catch {
            }
            void lease.ackIntent(intent.id);
            onToastRef.current?.(tRef.current('ghostCard.openInDesktop'), 'info');
            return;
          }
          void lease.ackIntent(intent.id);
          onToastRef.current?.(tRef.current('ghostCard.openInDesktop'), 'info');
        },
        onDirectoryRequest: (request) => {
          void lease.answerDirectory(request.id, null);
          onToastRef.current?.(tRef.current('ghostCard.openInDesktop'), 'info');
        },
        onActiveChange: (active) => setLeaseActive(active),
      },
    });
    leaseRef.current = lease;
    setLeaseActive(false);
    setPreviewLinkIntents([]);
    return () => {
      if (leaseRef.current === lease) leaseRef.current = null;
      setLeaseActive(false);
      lease.dispose();
    };
  }, [deviceId, pluginId]);

  useEffect(() => {
    formSession?.syncViewOnlineState();
  }, [formSession, online]);

  useEffect(() => {
    const lease = leaseRef.current;
    const isHidden = () =>
      !visible ||
      !online ||
      (typeof document !== 'undefined' && document.visibilityState === 'hidden');
    const clearSuspendedUi = () => {
      setPreviewLinkIntents([]);
      setPromptModal(null);
      setModelModal(null);
      if (lease) void lease.suspend();
    };
    if (isHidden()) {
      clearSuspendedUi();
    } else if (lease) {
      lease.resume();
    }
    const onVisibility = () => {
      if (isHidden()) {
        clearSuspendedUi();
      } else if (lease) {
        lease.resume();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
      return () => document.removeEventListener('visibilitychange', onVisibility);
    }
    return undefined;
  }, [online, visible]);

  const effectiveInFlightClick = formSession ? formSessionSnapshot.inFlightClick : inFlightClick;
  const effectiveLocalClick = formSession ? formSessionSnapshot.localClick : localClick;

  useEffect(() => {
    if (!effectiveLocalClick) return;
    const targetClick = effectiveLocalClick;
    const inFlight =
      effectiveInFlightClick === targetClick ||
      inFlightClickRef.current === targetClick ||
      formSessionRef.current?.getSnapshot().inFlightClick === targetClick;
    const checkRelease = (now: number) => {
      if (
        shouldReleaseGhostCardLocalClick(targetClick, {
          revision: revisionRef.current,
          host: pendingRef.current,
          now,
        })
      ) {
        setLocalClick((prev) => (prev === targetClick ? null : prev));
        formSessionRef.current?.clearLocalActionClick(targetClick);
        return true;
      }
      return false;
    };
    if (checkRelease(inFlight ? targetClick.startedAt : Date.now())) return;
    if (inFlight) return;
    const remainingMs = Math.max(
      0,
      targetClick.startedAt + GHOST_CARD_PENDING_LEGACY_MS - Date.now(),
    );
    const timer = setTimeout(() => {
      checkRelease(Date.now());
    }, remainingMs);
    return () => clearTimeout(timer);
  }, [effectiveInFlightClick, effectiveLocalClick, pending, revision]);

  useEffect(() => {
    setUploadError('');
    setPromptModal((prev) => (prev && prev.revision !== revision ? null : prev));
    setModelModal((prev) => (prev && prev.revision !== revision ? null : prev));
    for (const key of promptDraftsRef.current.keys()) {
      if (!key.endsWith(`\0${revision}`)) {
        promptDraftsRef.current.delete(key);
      }
    }
  }, [revision]);

  const activeLocalClick = effectiveInFlightClick ?? effectiveLocalClick;
  const busyState = useMemo(
    () => resolveGhostCardBusy(activeLocalClick, pending),
    [activeLocalClick, pending],
  );
  isCardBusyRef.current = Boolean(busyState || uploadingAttachment || sessionAttachPending);
  const pendingNotice = useMemo(
    () => (busyState ? null : ghostCardPendingNotice(pending)),
    [busyState, pending],
  );

  const mailPendingDeadline = parsed?.mail?.pendingSend?.deadline;
  const mailKey = parsed?.mail?.key;
  const sendingNowBusy = Boolean(mailKey && busyState?.actionId === `mail:now:${mailKey}`);
  const countdownVisible = visible && documentVisible;
  useEffect(() => {
    if (mailPendingDeadline === undefined || sendingNowBusy) {
      expiredCountdownKeyRef.current = null;
      return;
    }
    if (!countdownVisible) return;
    const countdownKey = `${mailKey ?? ''}:${mailPendingDeadline}`;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const sync = () => {
      stop();
      if (disposed) return;
      const now = Date.now();
      setCountdownNow(now);
      const remainingMs = mailPendingDeadline - now;
      if (remainingMs <= 0) {
        if (expiredCountdownKeyRef.current !== countdownKey) {
          expiredCountdownKeyRef.current = countdownKey;
          onRevalidateRef.current?.();
        }
        return;
      }
      timer = setTimeout(sync, msUntilNextSecondBoundary(remainingMs));
    };
    sync();
    return () => {
      disposed = true;
      stop();
    };
  }, [countdownVisible, mailKey, mailPendingDeadline, sendingNowBusy]);

  const keepInteractionMounted = Boolean(
    leaseActive ||
      effectiveInFlightClick ||
      effectiveLocalClick ||
      confirmRequest ||
      polledModelPicker ||
      modalBusy ||
      formChangePending ||
      uploadingAttachment ||
      sessionAttachPending ||
      enlargedMailOpen ||
      previewLinkIntents.length > 0,
  );
  const hasVisibleInteractionUi = Boolean(
    busyState || pendingNotice || formSyncError || previewLinkIntents.length > 0,
  );

  useLayoutEffect(() => {
    onInteractionStateChangeRef.current?.({
      keepMounted: keepInteractionMounted,
      visible: hasVisibleInteractionUi,
    });
  }, [hasVisibleInteractionUi, keepInteractionMounted]);

  useEffect(() => {
    return () => {
      onInteractionStateChangeRef.current?.({ keepMounted: false, visible: false });
    };
  }, []);

  useEffect(() => {
    return () => {
      inFlightClickRef.current = null;
    };
  }, []);
  const plainLines = useMemo(
    () =>
      fallbackText
        ? ghostCardPlainText(fallbackText)
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
        : [],
    [fallbackText],
  );

  const resolveLinkHref = useCallback(
    (url: string): string | null => {
      const sessionLink = parseGhostCardSessionLink(url);
      if (sessionLink) {
        if (
          sessionLink.deviceId
            ? isScopedPeer(sessionLink.deviceId)
            : !deviceId || isScopedPeer(deviceId)
        ) {
          return null;
        }
        return sessionDeepLinkHref(
          {
            sessionId: sessionLink.sessionId,
            deviceId: sessionLink.deviceId ?? null,
            messageClientId: null,
          },
          sessionLink.deviceId ? '' : deviceId,
          isArchivedThread,
          undefined,
          buddies,
        );
      }
      return linkHost(url) ? url : null;
    },
    [buddies, deviceId, isArchivedThread],
  );

  const dispatchAction = useCallback(
    async (
      action: StructuredAction,
      extra?: {
        prompt?: string;
        modelSelection?: PluginModelSelection;
        expectedRevision?: string;
        mailAttachment?: { url: string; name: string };
        skipFlush?: boolean;
      },
    ): Promise<boolean> => {
      if (inFlightClickRef.current || formSessionRef.current?.hasInFlightAction()) return false;
      if (
        mailReadOnlyRef.current &&
        !isMailActionAllowedWhileReadOnly(parsedMailRef.current, historyMailRef.current, action.id)
      ) {
        return false;
      }
      if (action.submit && !hasWireFormRef.current) {
        return false;
      }
      if (
        action.submit &&
        !extra?.mailAttachment &&
        (formSubmitBlockedRef.current || formSessionRef.current?.isSubmitBlocked())
      ) {
        return false;
      }
      const targetRevision = extra?.expectedRevision ?? revisionRef.current;
      if (extra?.expectedRevision !== undefined && extra.expectedRevision !== revisionRef.current) {
        return false;
      }
      if (!leaseRef.current || !onlineRef.current) {
        onToastRef.current?.(t('ghostCard.offlineAction'), 'error');
        return false;
      }
      if (action.submit && !extra?.mailAttachment && !commitPendingDrafts('submit')) {
        return false;
      }
      const clickedFormKey = formKeyRef.current;
      const clickedChangeAction = changeActionRef.current;
      const clickedMailKey = parsedMailRef.current?.key;
      const clickedHasForm = hasWireFormRef.current;
      const session = formSessionRef.current;
      const hadPendingFlush = Boolean(
        !extra?.skipFlush && clickedChangeAction && session?.hasPendingChange(),
      );
      const allowRevisionRebase =
        extra?.expectedRevision === undefined && (Boolean(action.submit) || hadPendingFlush);
      const clickedValuesSignature = action.submit
        ? JSON.stringify(session ? session.getValues() : latestFormValuesRef.current)
        : null;
      const startedAt = Date.now();
      const label = normalizeGhostCardPendingLabel(action.pendingLabel);
      const click: GhostCardLocalClick = {
        actionId: action.id,
        ...(label ? { label } : {}),
        revision: targetRevision,
        startedAt,
        ...(pendingRef.current?.clickId ? { seenClickId: pendingRef.current.clickId } : {}),
      };
      inFlightClickRef.current = click;
      if (session) {
        session.beginActionClick(click);
      } else {
        setInFlightClick(click);
        setLocalClick(click);
      }
      const expectedChangeGen = session?.getChangeGeneration() ?? 0;
      const hasFormChanged = () =>
        formKeyRef.current !== clickedFormKey ||
        changeActionRef.current !== clickedChangeAction ||
        parsedMailRef.current?.key !== clickedMailKey ||
        hasWireFormRef.current !== clickedHasForm;
      const hasReviewedValuesChanged = () => {
        if (!action.submit || clickedValuesSignature === null) return false;
        const currentValues = session ? session.getValues() : latestFormValuesRef.current;
        return JSON.stringify(currentValues) !== clickedValuesSignature;
      };
      const isStaleForInvoke = () =>
        !mountedRef.current ||
        !onlineRef.current ||
        (action.submit &&
          !extra?.mailAttachment &&
          (formSubmitBlockedRef.current || Boolean(formSessionRef.current?.isSubmitBlocked()))) ||
        hasFormChanged() ||
        hasReviewedValuesChanged() ||
        !isCardActionStillAvailable(
          parsedRef.current,
          historyMailRef.current,
          mailReadOnlyRef.current,
          action,
        ) ||
        (!allowRevisionRebase && revisionRef.current !== targetRevision);
      const cancelStaleClick = () => {
        if (inFlightClickRef.current === click) {
          inFlightClickRef.current = null;
          setInFlightClick((prev) => (prev === click ? null : prev));
        }
        setLocalClick((prev) => (prev === click ? null : prev));
        session?.clearActionClick(click);
        onRevalidateRef.current?.();
      };
      const runDispatch = async (): Promise<boolean> => {
      let flushedOk = true;
      try {
        if (!extra?.skipFlush) {
          if (action.submit) {
            flushedOk = await flushPendingFormChange();
            if (!mountedRef.current || !leaseRef.current || !onlineRef.current) {
              throw new Error('Card unavailable');
            }
            if (isStaleForInvoke()) {
              cancelStaleClick();
              return false;
            }
            if (
              !parsedMailRef.current &&
              session &&
              session.hasUnconfirmedChange() &&
              clickedChangeAction
            ) {
              const recovered = await session.retryUnconfirmedNow();
              if (!recovered) throw new Error('CARD_FORM_SYNC_FAILED');
              flushedOk = true;
            }
          } else if (clickedChangeAction) {
            flushedOk = await flushPendingFormChange().catch(() => false);
            if (!mountedRef.current || !leaseRef.current || !onlineRef.current) {
              throw new Error('Card unavailable');
            }
          }
        }
        if (isStaleForInvoke()) {
          cancelStaleClick();
          return false;
        }
        const activeLease = leaseRef.current;
        if (!activeLease) {
          throw new Error('Card unavailable');
        }
        let dispatchRevision = allowRevisionRebase ? revisionRef.current : targetRevision;
        const dispatchValues = session ? session.getValues() : latestFormValuesRef.current;
        await activeLease.dispatchAction({
          sessionId,
          callId,
          actionId: action.id,
          revision: dispatchRevision,
          ...(extra?.prompt !== undefined ? { prompt: extra.prompt } : {}),
          ...(extra?.modelSelection !== undefined ? { modelSelection: extra.modelSelection } : {}),
          ...(action.submit ? { formValues: dispatchValues } : {}),
          ...(clickedChangeAction ? { formKey: clickedChangeAction } : {}),
          ...(extra?.mailAttachment ? { mailAttachment: extra.mailAttachment } : {}),
          beforeInvoke: () => {
            if (isStaleForInvoke()) return null;
            dispatchRevision = allowRevisionRebase ? revisionRef.current : targetRevision;
            const latestValues = session ? session.getValues() : latestFormValuesRef.current;
            return {
              revision: dispatchRevision,
              ...(action.submit ? { formValues: latestValues } : {}),
            };
          },
        });
        const delivered: GhostCardLocalClick = {
          ...click,
          revision: dispatchRevision,
          startedAt: Date.now(),
        };
        if (inFlightClickRef.current === click) {
          inFlightClickRef.current = null;
          setInFlightClick((prev) => (prev === click ? null : prev));
          if (!session) {
            setLocalClick((prev) => (prev === click ? delivered : prev));
          }
        }
        session?.finishActionClick(click, delivered);
        if (action.submit && session) {
          session.markSubmitted(expectedChangeGen);
        } else if (clickedChangeAction && flushedOk && session && !session.hasUnconfirmedChange()) {
          session.markDeliveredBaseline(expectedChangeGen);
        }
        onRevalidateRef.current?.();
        return true;
      } catch (err) {
        if (err instanceof GhostCardDispatchCancelledError) {
          cancelStaleClick();
          return false;
        }
        if (inFlightClickRef.current === click) {
          inFlightClickRef.current = null;
          setInFlightClick((prev) => (prev === click ? null : prev));
        }
        setLocalClick((prev) => (prev === click ? null : prev));
        session?.clearActionClick(click);
        onToastRef.current?.(
          t(
            action.submit && session?.hasUnconfirmedChange()
              ? 'ghostCard.formSyncFailed'
              : 'ghostCard.actionFailed',
          ),
          'error',
        );
        onRevalidateRef.current?.();
        return false;
      }
      };
      const actionPromise = runDispatch();
      inFlightActionPromiseRef.current = actionPromise;
      try {
        return await actionPromise;
      } finally {
        if (inFlightActionPromiseRef.current === actionPromise) {
          inFlightActionPromiseRef.current = null;
        }
      }
    },
    [callId, commitPendingDrafts, flushPendingFormChange, sessionId, t],
  );

  const handleAttachMailFile = useCallback(
    async (file: File) => {
      const mail = parsedMailRef.current;
      const session = formSessionRef.current;
      if (
        !mail ||
        !session ||
        mailReadOnlyRef.current ||
        !onlineRef.current ||
        inFlightClickRef.current ||
        session.hasInFlightAction() ||
        uploadAbortRef.current ||
        session.getSnapshot().attachPending
      ) {
        return;
      }
      if (file.size > MAIL_ATTACHMENT_MAX_BYTES) {
        setUploadError(t('ghostCard.mailAttachTooLarge'));
        return;
      }
      const controller = new AbortController();
      uploadAbortRef.current = controller;
      setUploadingAttachment(true);
      setUploadError('');
      await session.runAttachmentDelivery(async () => {
        let uploadedPath: string | null = null;
        let delivered = false;
        try {
          if (!mountedRef.current || controller.signal.aborted || mailReadOnlyRef.current) {
            return false;
          }
          const uploaded = await api.uploadAttachment(deviceId, file, {
            signal: controller.signal,
            preserveOriginal: true,
          });
          uploadedPath = uploaded.path;
          if (!mountedRef.current || controller.signal.aborted || mailReadOnlyRef.current) {
            return false;
          }
          const rawName = sanitizeAttachmentFilename(file.name, file.type || undefined);
          const safeName =
            !rawName.trim() || rawName.length > 255 || /[\\/\x00-\x1f]/.test(rawName)
              ? 'attachment'
              : rawName;
          delivered = await dispatchAction(
            {
              id: `mail:attach:${mail.key}`,
              label: '',
              disabled: false,
              submit: true,
            },
            {
              mailAttachment: { url: uploaded.url || uploaded.path, name: safeName },
              skipFlush: true,
            },
          );
          if (!delivered && mountedRef.current && !controller.signal.aborted) {
            setUploadError(t('ghostCard.mailAttachFailed'));
          }
          return delivered;
        } catch {
          if (mountedRef.current && !controller.signal.aborted) {
            setUploadError(t('ghostCard.mailAttachFailed'));
          }
          return false;
        } finally {
          if (uploadedPath && !delivered) {
            void api.discardUploadedAttachment({ path: uploadedPath }).catch(() => undefined);
          }
          if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
          if (mountedRef.current) setUploadingAttachment(false);
        }
      });
    },
    [deviceId, dispatchAction, t],
  );

  const handleCopy = useCallback(
    async (text: string) => {
      const ok = await copyTextToClipboard(text);
      onToastRef.current?.(
        t(ok ? 'ghostCard.copied' : 'ghostCard.copyFailed'),
        ok ? 'info' : 'error',
      );
    },
    [t],
  );

  const handleTriggerAction = useCallback(
    (action: StructuredAction) => {
      if (action.url) return;
      if (action.copy !== undefined) {
        void handleCopy(action.copy);
        return;
      }
      if (action.prompt !== undefined) {
        setPromptModal({ action, revision: revisionRef.current });
        return;
      }
      if (action.modelSelect) {
        setModelModal({ action, revision: revisionRef.current });
        return;
      }
      void dispatchAction(action);
    },
    [dispatchAction, handleCopy],
  );

  const dismissPreviewIntent = useCallback((id: string) => {
    void leaseRef.current?.ackIntent(id);
    setPreviewLinkIntents((prev) => prev.filter((entry) => entry.id !== id));
  }, []);

  if (!parsed) return null;

  const liveBadge = parsed.live ? (
    <span className="nara-gcard-live" title={parsed.live}>
      <span className="nara-gcard-live-dot" aria-hidden="true" />
      <span className="nara-gcard-live-label">{parsed.live}</span>
    </span>
  ) : undefined;

  const locked = !online || busyState !== null || uploadingAttachment || sessionAttachPending;
  const busyActionPresent = Boolean(
    busyState &&
      (parsed.structured
        ? hasVisibleStructuredBusyAction(
            parsed.structured,
            parsed.items,
            plainLines,
            busyState.actionId,
          )
        : parsed.items.some((item) => {
            if (item.id === busyState.actionId) return !item.url;
            return Boolean(
              item.clearAction &&
                !item.clearAction.selected &&
                item.clearAction.id === busyState.actionId,
            );
          })),
  );
  const suppressDuplicateMailBody = Boolean(
    parsed.mail && hasExternalBody && !parsed.form?.length && !renderMailExtension,
  );
  const showNativeMailCard = Boolean(
    (parsed.mail || parsed.legacyMail) && !suppressDuplicateMailBody && !renderMailExtension,
  );
  const mailHeaderShowsFormSyncError = Boolean(
    showNativeMailCard &&
      parsed.mail &&
      !mailReadOnly &&
      !parsed.mail.pendingSend &&
      !formChangePending,
  );
  const orphanBusyLabel =
    busyState && !busyActionPresent ? busyState.label || t('ghostCard.status.running') : null;
  const noticeText = busyState?.slow
    ? t('ghostCard.actionSlow')
    : pendingNotice
      ? pendingNotice.kind === 'rejected'
        ? pendingNotice.note || t('ghostCard.actionFailed')
        : t('ghostCard.actionUnconfirmed')
      : formSyncError && !mailHeaderShowsFormSyncError
        ? t('ghostCard.formSyncFailed')
        : orphanBusyLabel;
  const noticeBusy = Boolean(
    busyState?.slow ||
      (!pendingNotice && !(formSyncError && !mailHeaderShowsFormSyncError) && orphanBusyLabel),
  );

  const modals = (
    <>
      {confirmRequest && (
        <GhostCardConfirmModal
          confirm={confirmRequest}
          busy={modalBusy}
          onAnswer={(confirmed) => {
            const req = confirmRequest;
            setModalBusy(true);
            void leaseRef.current
              ?.answerConfirm(req.id, confirmed)
              .catch(() => onToastRef.current?.(t('ghostCard.actionFailed'), 'error'))
              .finally(() => {
                setModalBusy(false);
                onRevalidateRef.current?.();
              });
          }}
        />
      )}
      {polledModelPicker && (
        <GhostCardPolledModelPicker
          deviceId={deviceId}
          request={polledModelPicker}
          busy={modalBusy}
          onAnswer={(selection) => {
            const req = polledModelPicker;
            setModalBusy(true);
            void leaseRef.current
              ?.answerModelPicker(req.requestId, selection)
              .catch(() => onToastRef.current?.(t('ghostCard.actionFailed'), 'error'))
              .finally(() => {
                setModalBusy(false);
                onRevalidateRef.current?.();
              });
          }}
        />
      )}
      {promptModal && (
        <GhostCardPromptModal
          key={`${promptModal.action.id}\0${promptModal.revision}`}
          title={promptModal.action.label}
          placeholder={promptModal.action.prompt}
          initialValue={
            promptDraftsRef.current.get(`${promptModal.action.id}\0${promptModal.revision}`) ?? ''
          }
          busy={busyState !== null}
          onDraftChange={(nextValue) => {
            const draftKey = `${promptModal.action.id}\0${promptModal.revision}`;
            if (nextValue) promptDraftsRef.current.set(draftKey, nextValue);
            else promptDraftsRef.current.delete(draftKey);
          }}
          onCancel={() => {
            promptDraftsRef.current.delete(`${promptModal.action.id}\0${promptModal.revision}`);
            setPromptModal(null);
          }}
          onSubmit={(value) => {
            const target = promptModal;
            promptDraftsRef.current.delete(`${target.action.id}\0${target.revision}`);
            setPromptModal(null);
            void dispatchAction(target.action, {
              prompt: value,
              expectedRevision: target.revision,
            });
          }}
        />
      )}
      {modelModal && (
        <GhostCardModelPickerModal
          deviceId={deviceId}
          title={modelModal.action.label}
          clearLabel={modelModal.action.clearAction?.label}
          busy={busyState !== null}
          onCancel={() => setModelModal(null)}
          onClear={
            modelModal.action.clearAction &&
            !modelModal.action.clearAction.selected &&
            !modelModal.action.disabled
              ? () => {
                  const target = modelModal;
                  const clearAct: StructuredAction = {
                    id: target.action.clearAction!.id,
                    label: target.action.clearAction!.label,
                    disabled: false,
                  };
                  setModelModal(null);
                  void dispatchAction(clearAct, { expectedRevision: target.revision });
                }
              : undefined
          }
          onSelect={(selection) => {
            const target = modelModal;
            setModelModal(null);
            void dispatchAction(target.action, {
              modelSelection: selection,
              expectedRevision: target.revision,
            });
          }}
        />
      )}
      {enlargedMailOpen && !expanded && parsed.mail && (
        <EnlargedMailCardModal
          deviceId={deviceId}
          sessionId={sessionId}
          callId={callId}
          accountScope={accountScope}
          online={online}
          fallbackData={data}
          mediaContext={mediaContext}
          onPreviewImage={onPreviewImage}
          onToast={onToast}
          onRevalidateParent={() => onRevalidateRef.current?.()}
          onClose={() => {
            setEnlargedMailOpen(false);
          }}
        />
      )}
    </>
  );

  const previewBanner =
    previewLinkIntents.length > 0 ? (
      <div className="nara-gcard-preview-list" role="status" aria-live="polite">
        {previewLinkIntents.map((intent) => (
          <div key={intent.id} className="nara-gcard-preview-bar">
            <NaraLink
              href={intent.url}
              className="nara-gcard-btn is-secondary is-compact"
              onClick={() => dismissPreviewIntent(intent.id)}
            >
              <ExternalLink size={12} strokeWidth={1.9} aria-hidden="true" />
              <span className="nara-gcard-btn-label">{intent.host}</span>
            </NaraLink>
            <button
              type="button"
              className="nara-gcard-icon-btn"
              aria-label={t('ghostCard.close')}
              title={t('ghostCard.close')}
              onClick={() => dismissPreviewIntent(intent.id)}
            >
              <X size={12} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
        ))}
      </div>
    ) : null;

  const standaloneFormSection =
    parsed.form && parsed.form.length > 0 && !parsed.mail && !parsed.legacyMail
      ? renderFormExtension
        ? renderFormExtension(parsed)
        : (
            <GhostCardForm
              fields={parsed.form}
              values={formValues}
              disabled={locked}
              readOnly={false}
              deviceId={deviceId}
              online={online}
              visible={visible}
              expanded={expanded}
              onChangeField={handleFormFieldChange}
              onChangeValues={handleFormValuesChange}
              onSubmitBlockedChange={handleFormSubmitBlockedChange}
              registerCommitDraft={registerCommitDraft}
              onPreviewImage={onPreviewImage}
            />
          )
      : null;

  if (parsed.structured) {
    const structuredItems = effectiveFormSubmitBlocked
      ? parsed.items.map((item) => (item.submit ? { ...item, disabled: true } : item))
      : parsed.items;
    return (
      <>
        <PluginStructuredCard
          lines={plainLines}
          structured={parsed.structured}
          items={structuredItems}
          liveStatus={liveBadge}
          busyAction={busyState?.actionId}
          busyLabel={busyState?.label}
          locked={locked}
          formContent={standaloneFormSection}
          resolveLinkHref={resolveLinkHref}
          onTriggerAction={handleTriggerAction}
        />
        {previewBanner}
        {noticeText && (
          <div className="nara-gcard-pending-bar" role="status" aria-live="polite">
            {noticeBusy && (
              <span className="nara-gcard-breathe-dot is-tone-running" aria-hidden="true" />
            )}
            <span>{noticeText}</span>
          </div>
        )}
        {modals}
      </>
    );
  }

  const title =
    plainLines[0] ??
    (parsed.mail && !suppressDuplicateMailBody && !showNativeMailCard
      ? readMailField(parsed.mail, 'subject')
      : undefined);
  const subLines = plainLines.slice(1);
  const titleLink = findCardTitleLink(parsed.items, title);
  const titleHref = titleLink?.action.url ? resolveLinkHref(titleLink.action.url) : null;
  const settingsAction = parsed.items.find(
    (action) =>
      action.id === 'prui:settings' || (action.iconOnly && action.icon === 'settings'),
  );
  const prState = resolvePrState(parsed.prStatus, parsed.items);
  const hasPendingPrChecks = parsed.prStatus.some(
    (slot) => slot.status?.checks && slot.status.checks.pending > 0,
  );
  const toggleActions = parsed.items.filter((action) => action.toggle);
  const modelSelectActions = parsed.items.filter((action) => isModelPickerAction(action));
  const scopeTabs = parsed.items.filter((action) => action.id.startsWith('prset:scope:'));
  const scopeTabSet = new Set(scopeTabs.map((action) => action.id));
  const settingsOpen =
    Boolean(parsed.prSettings) ||
    toggleActions.length > 0 ||
    scopeTabs.length > 0 ||
    modelSelectActions.length > 0;
  const hideMailFooter = Boolean(historyMail || parsed.mail?.state === 'deleted');
  const footerItems = (hideMailFooter ? [] : parsed.items)
    .filter(
      (action) =>
        action !== titleLink?.action &&
        action !== settingsAction &&
        !action.toggle &&
        !isModelPickerAction(action) &&
        !scopeTabSet.has(action.id),
    )
    .map((action) => {
      const isMailSend = Boolean(parsed.mail && action.id === `mail:send:${parsed.mail.key}`);
      const isReadOnlyBlocked =
        mailReadOnly && !isMailActionAllowedWhileReadOnly(parsed.mail, historyMail, action.id);
      const isSubmitOverflowBlocked = Boolean(action.submit && effectiveFormSubmitBlocked);
      return {
        ...action,
        ...(isMailSend ? { primary: true } : {}),
        ...(isReadOnlyBlocked || isSubmitOverflowBlocked ? { disabled: true } : {}),
      };
    });
  const leftFooter = footerItems.filter((action) => !action.primary && !action.danger);
  const rightFooter = footerItems.filter((action) => action.primary || action.danger);
  const mailStateText = parsed.mail ? mailCardStatus(parsed.mail, countdownNow) : '';
  const mailRemainingFraction = parsed.mail?.pendingSend
    ? mailSendRemainingFraction(parsed.mail, countdownNow)
    : 0;
  const bodyHasMarkdown = Boolean(fallbackText && fallbackText.trim() && plainLines.length === 0);
  const hasVisibleGenericBody = Boolean(
    title ||
      prState ||
      settingsAction ||
      (parsed.mail && !suppressDuplicateMailBody) ||
      parsed.legacyMail ||
      bodyHasMarkdown ||
      parsed.prStatus.length > 0 ||
      settingsOpen ||
      parsed.mail ||
      (parsed.form && parsed.form.length > 0) ||
      parsed.taskArchive ||
      previewBanner ||
      noticeText ||
      leftFooter.length > 0 ||
      rightFooter.length > 0 ||
      liveBadge,
  );

  if (!hasVisibleGenericBody) {
    return <>{modals}</>;
  }

  const renderFooterControl = (action: StructuredAction) => {
    const isSendNow = Boolean(
      parsed.mail?.pendingSend && action.id === `mail:now:${parsed.mail.key}`,
    );
    if (isSendNow && parsed.mail) {
      const busy = busyState?.actionId === action.id;
      const disabled = action.disabled || locked || busy;
      const fillPct = Math.round((1 - mailRemainingFraction) * 100);
      return (
        <button
          key={action.id}
          type="button"
          data-ghost-card-submit={action.submit ? 'true' : undefined}
          className={`nara-gcard-btn is-secondary is-compact nara-gcard-send-now-btn ${busy ? 'is-busy' : ''}`}
          disabled={disabled}
          aria-busy={busy || undefined}
          aria-label={`${action.label}, ${mailStateText}`}
          title={action.label}
          onMouseDown={action.submit ? (e) => e.preventDefault() : undefined}
          onClick={() => handleTriggerAction(action)}
        >
          <span
            className="nara-gcard-send-now-fill"
            aria-hidden="true"
            style={{ width: `${fillPct}%` }}
          />
          <span className="nara-gcard-btn-label">
            {busy && busyState?.label ? busyState.label : action.label}
          </span>
        </button>
      );
    }
    return (
      <CardActionControl
        key={action.id}
        action={action}
        busyAction={busyState?.actionId}
        busyLabel={busyState?.label}
        locked={locked}
        compact
        resolveLinkHref={resolveLinkHref}
        onTrigger={handleTriggerAction}
      />
    );
  };

  return (
    <div className="nara-gcard-generic">
      {(title ||
        prState ||
        settingsAction ||
        (parsed.mail && !suppressDuplicateMailBody && !showNativeMailCard)) && (
        <div className="nara-gcard-head">
          <div className="nara-gcard-head-main">
            {prState ? (
              <span className="nara-gcard-pr-glyph-wrap" data-state={prState} aria-hidden="true">
                <PrGlyph state={prState} working={Boolean(busyState) || hasPendingPrChecks} size={17} />
              </span>
            ) : settingsAction ? (
              <span className="nara-gcard-head-glyph" aria-hidden="true">
                <GitBranch size={15} strokeWidth={1.85} />
              </span>
            ) : parsed.mail ? (
              <span className="nara-gcard-head-glyph" aria-hidden="true">
                <Mail size={15} strokeWidth={1.85} />
              </span>
            ) : null}
            <div className="nara-gcard-head-titles">
              {title && (
                <div className="nara-gcard-title-row">
                  <span className="nara-gcard-title">{title}</span>
                  {titleLink && titleHref && (
                    <NaraLink
                      href={titleHref}
                      className="nara-gcard-icon-link"
                      title={`${title} · ${titleLink.host}`}
                      aria-label={`${title} (${titleLink.host})`}
                    >
                      <ExternalLink size={12} strokeWidth={1.9} aria-hidden="true" />
                    </NaraLink>
                  )}
                </div>
              )}
              {subLines.map((line, idx) => (
                <div key={idx} className="nara-gcard-subtitle">
                  {line}
                </div>
              ))}
            </div>
          </div>
          {settingsAction && (
            <div className="nara-gcard-head-end">
              <button
                type="button"
                className={`nara-gcard-icon-btn ${settingsOpen ? 'is-selected' : ''} ${busyState?.actionId === settingsAction.id ? 'is-busy' : ''}`}
                disabled={settingsAction.disabled || locked}
                aria-expanded={settingsOpen}
                aria-busy={busyState?.actionId === settingsAction.id || undefined}
                aria-label={settingsAction.label}
                title={settingsAction.label}
                onClick={() => handleTriggerAction(settingsAction)}
              >
                <Settings size={14} strokeWidth={1.85} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      )}

      {bodyHasMarkdown && fallbackText && (
        <div className="nara-gcard-body">
          <MarkdownProse text={fallbackText.trim()} mediaContext={mediaContext} />
        </div>
      )}

      {parsed.prStatus.length > 0 && (
        <div className="nara-gcard-pr-strip">
          {parsed.prStatus.map((slot) => (
            <PrStatusRow key={slot.key} slot={slot} />
          ))}
        </div>
      )}

      {settingsOpen && (
        <div className="nara-gcard-settings-panel">
          {parsed.prSettings?.title && (
            <div className="nara-gcard-detail-actions-label">{parsed.prSettings.title}</div>
          )}
          {scopeTabs.length > 0 && (
            <div className="nara-gcard-segmented" role="tablist">
              {scopeTabs.map((tab) => {
                const busy = busyState?.actionId === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={tab.selected === true}
                    aria-busy={busy || undefined}
                    disabled={tab.disabled || locked}
                    className={`nara-gcard-seg-btn ${tab.selected ? 'is-selected' : ''} ${busy ? 'is-busy' : ''}`}
                    onClick={() => handleTriggerAction(tab)}
                  >
                    {busy && busyState?.label
                      ? busyState.label
                      : (tab.displayParts?.[0] ?? tab.label)}
                  </button>
                );
              })}
            </div>
          )}
          {(parsed.prSettings?.lines ?? []).map((line, idx) => (
            <div key={idx} className="nara-gcard-detail-note">
              {line}
            </div>
          ))}
          {toggleActions.map((action) => {
            const busy = busyState?.actionId === action.id;
            const checked = action.toggle?.on === true;
            return (
              <div key={action.id} className="nara-gcard-toggle-row">
                <div className="nara-gcard-toggle-text">
                  <span className="nara-gcard-toggle-label">
                    {action.toggle?.title ?? action.label}
                  </span>
                  {action.toggle?.hint && (
                    <span className="nara-gcard-detail-actions-hint">{action.toggle.hint}</span>
                  )}
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={checked}
                  aria-label={action.toggle?.title ?? action.label}
                  aria-busy={busy || undefined}
                  disabled={action.disabled || locked}
                  className={`nara-gcard-switch ${checked ? 'is-on' : ''} ${busy ? 'is-busy' : ''}`}
                  onClick={() => handleTriggerAction(action)}
                >
                  <span className="nara-gcard-switch-thumb" aria-hidden="true" />
                </button>
              </div>
            );
          })}
          {modelSelectActions.map((action) => {
            const busy = busyState?.actionId === action.id;
            const clearBusy = Boolean(
              action.clearAction && busyState?.actionId === action.clearAction.id,
            );
            return (
              <div key={action.id} className="nara-gcard-model-row">
                <span className="nara-gcard-model-row-label">{action.label}</span>
                <div className="nara-gcard-model-row-controls">
                  <button
                    type="button"
                    aria-busy={busy || undefined}
                    className={`nara-gcard-btn is-secondary is-compact ${busy ? 'is-busy' : ''}`}
                    disabled={action.disabled || locked}
                    onClick={() => handleTriggerAction(action)}
                  >
                    <Cpu size={12} strokeWidth={1.85} aria-hidden="true" />
                    <span className="nara-gcard-btn-label">
                      {busy && busyState?.label
                        ? busyState.label
                        : action.displayParts?.[0] || t('ghostCard.chooseModel')}
                    </span>
                  </button>
                  {action.clearAction && !action.clearAction.selected && (
                    <button
                      type="button"
                      aria-busy={clearBusy || undefined}
                      className={`nara-gcard-icon-btn ${clearBusy ? 'is-busy' : ''}`}
                      disabled={action.disabled || locked}
                      title={action.clearAction.label}
                      aria-label={action.clearAction.label}
                      onClick={() =>
                        handleTriggerAction({
                          id: action.clearAction!.id,
                          label: action.clearAction!.label,
                          disabled: false,
                        })
                      }
                    >
                      <X size={13} strokeWidth={2} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {(parsed.mail || parsed.legacyMail) &&
        (renderMailExtension ? (
          renderMailExtension(parsed)
        ) : suppressDuplicateMailBody ? (
          parsed.mail?.pendingSend && mailStateText ? (
            <div className="nara-gcard-mail-countdown" role="status" aria-live="polite">
              <div className="nara-gcard-mail-countdown-track" aria-hidden="true">
                <span
                  className="nara-gcard-mail-countdown-fill"
                  style={{ width: `${Math.round((1 - mailRemainingFraction) * 100)}%` }}
                />
              </div>
              <span className="nara-gcard-mail-status">{mailStateText}</span>
            </div>
          ) : null
        ) : (
          <MailCardView
            mail={parsed.mail}
            legacyMail={parsed.legacyMail}
            fields={effectiveFormFields ?? []}
            values={formValues}
            countdownNow={countdownNow}
            deviceId={deviceId}
            online={online}
            visible={visible}
            busy={busyState !== null}
            submitBlocked={effectiveFormSubmitBlocked}
            formChangePending={formChangePending}
            formSyncError={formSyncError}
            expanded={expanded}
            mailUpload={parsed.mailUpload}
            uploadingAttachment={uploadingAttachment || sessionAttachPending}
            uploadError={uploadError}
            onChangeField={handleFormFieldChange}
            onChangeValues={handleFormValuesChange}
            onSubmitBlockedChange={handleFormSubmitBlockedChange}
            registerCommitDraft={registerCommitDraft}
            onAttachFile={(file) => void handleAttachMailFile(file)}
            onEnlarge={!expanded && parsed.mail ? handleOpenEnlargedMail : undefined}
            onPreviewImage={onPreviewImage}
          />
        ))}

      {standaloneFormSection}

      {parsed.taskArchive && (
        <div className="nara-gcard-archive-bar">
          <Archive size={13} strokeWidth={1.85} aria-hidden="true" />
          <span className="nara-gcard-archive-label">{t('ghostCard.taskArchiveReady')}</span>
        </div>
      )}

      {previewBanner}

      {noticeText && (
        <div className="nara-gcard-pending-bar" role="status" aria-live="polite">
          {noticeBusy && (
            <span className="nara-gcard-breathe-dot is-tone-running" aria-hidden="true" />
          )}
          <span>{noticeText}</span>
        </div>
      )}

      {(leftFooter.length > 0 || rightFooter.length > 0 || liveBadge) && (
        <div className="nara-gcard-footer">
          <div className="nara-gcard-footer-left">
            {leftFooter.map(renderFooterControl)}
            {liveBadge}
          </div>
          {rightFooter.length > 0 && (
            <div className="nara-gcard-footer-right">
              {rightFooter.map(renderFooterControl)}
            </div>
          )}
        </div>
      )}

      {modals}
    </div>
  );
}
