import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type { UnsentInputMutation } from '@cindy/device-link';
import { api } from '../../api';
import { beginQueueEditLock, queueEditUnlock } from './queueEditLock';
import { getManagedDesktopAttachmentUrl, type NaraSerializedAttachment } from '../../attachments';
import type { MessageKey } from '../../i18n';
import { randomUuid } from '../../net/browserCrypto';
import { extractErrorCode } from '../../net/channelErrors';
import { isUncertainDeliveryError } from '../../net/tabSyncHub';
import { resolveQueuePauseState } from '../../queuePauseState';
import type {
  QueuedInputItem,
  RawMessage,
  ThreadInputProjection,
  UnifiedThread,
  UnsentQueuedInput,
} from '../../types';
import { backUpWithdrawal, isWithdrawing, removeFailedSends } from '../../failedSends';
import { UNSENT_INPUT_GONE_ERROR_CODE } from '../../runtimeErrorCodes';
import { useDismissableLayer } from '../useDismissableLayer';
import {
  formatErrorMessage,
  isCancelledByStop,
  type OpenQueueMenuState,
  type PendingQueueWithdrawalRecord,
  type ThreadViewProps,
} from './types';
import type { useThreadDraftBridge } from './useThreadDraftBridge';
import type { useThreadModelSwitchQueue } from './useThreadModelSwitchQueue';
import {
  claimWithdrawalConsumption,
  clearPendingWithdrawal,
  loadPendingWithdrawals,
  savePendingWithdrawal,
} from './withdrawalStorage';

type PreparedAttachment = { file: File | null; uploaded: NaraSerializedAttachment };

async function captureQueuedAttachments(
  files: readonly NaraSerializedAttachment[],
  executorId: string,
  signal: AbortSignal,
  freshlyUploaded: NaraSerializedAttachment[],
): Promise<PreparedAttachment[] | null> {
  const prepared: PreparedAttachment[] = [];
  for (const fileRef of files) {
    if (signal.aborted) return null;
    const managedUrl = getManagedDesktopAttachmentUrl(fileRef);
    if (managedUrl) {
      const fetched = await api.fetchRemoteMedia(executorId, managedUrl, {
        thumbnail: false,
        sha256: fileRef.sha256 || undefined,
        signal,
      });
      let blob: Blob;
      try {
        const response = await fetch(fetched.url, { signal });
        if (!response.ok) {
          throw new Error(`Failed to capture queued attachment (${response.status})`);
        }
        blob = await response.blob();
      } finally {
        fetched.revoke?.();
      }
      if (signal.aborted) return null;
      const fileName = fileRef.originalName || fileRef.name || 'attachment';
      const mimeType =
        fileRef.mimeType || fetched.mimeType || blob.type || 'application/octet-stream';
      const localFile = new File([blob], fileName, { type: mimeType });
      const reuploaded = await api.uploadAttachment(executorId, localFile, { signal });
      freshlyUploaded.push(reuploaded);
      prepared.push({ file: localFile, uploaded: reuploaded });
    } else {
      prepared.push({ file: null, uploaded: fileRef });
    }
  }
  return prepared;
}

export interface UseQueuedItemEditorParams {
  activeThread: UnifiedThread;
  activeThreadIdRef: MutableRefObject<string>;
  accountScopeRef: MutableRefObject<string>;
  mountedRef: MutableRefObject<boolean>;
  coveredRef: MutableRefObject<boolean>;
  inputProjection: ThreadInputProjection | null;
  inputProjectionRef: MutableRefObject<ThreadInputProjection | null>;
  messagesRef: MutableRefObject<RawMessage[]>;
  pendingSendClientIdRef: MutableRefObject<string | null>;
  invalidatePendingSend: () => void;
  draftBridge: ReturnType<typeof useThreadDraftBridge>;
  modelQueue: ReturnType<typeof useThreadModelSwitchQueue>;
  aborting: boolean;
  inputBlocked?: boolean;
  hasUploadingAttachments: boolean;
  hasFailedAttachments: boolean;
  withdrawingEditClientId: string | null;
  setWithdrawingEditClientId: Dispatch<SetStateAction<string | null>>;
  setSendError: Dispatch<SetStateAction<string | null>>;
  setInteractionsCollapsed: Dispatch<SetStateAction<boolean>>;
  onWithdrawQueuedInput?: ThreadViewProps['onWithdrawQueuedInput'];
  onGetQueuedInputReceipt?: ThreadViewProps['onGetQueuedInputReceipt'];
  onSetQueuedInputEditLock?: ThreadViewProps['onSetQueuedInputEditLock'];
  onRemoveQueuedInput?: ThreadViewProps['onRemoveQueuedInput'];
  onSteerQueuedInput?: ThreadViewProps['onSteerQueuedInput'];
  onMutateUnsentInput?: ThreadViewProps['onMutateUnsentInput'];
  beginSendDispatch?: (threadId: string) => void;
  endSendDispatch?: (threadId: string) => void;
  t: (key: MessageKey) => string;
}

export function useQueuedItemEditor({
  activeThread,
  activeThreadIdRef,
  accountScopeRef,
  mountedRef,
  coveredRef,
  inputProjection,
  inputProjectionRef,
  messagesRef,
  pendingSendClientIdRef,
  invalidatePendingSend,
  draftBridge,
  modelQueue,
  aborting,
  inputBlocked = false,
  hasUploadingAttachments,
  hasFailedAttachments,
  withdrawingEditClientId,
  setWithdrawingEditClientId,
  setSendError,
  setInteractionsCollapsed,
  onWithdrawQueuedInput,
  onGetQueuedInputReceipt,
  onSetQueuedInputEditLock,
  onRemoveQueuedInput,
  onSteerQueuedInput,
  onMutateUnsentInput,
  beginSendDispatch,
  endSendDispatch,
  t,
}: UseQueuedItemEditorParams) {
  const { sending, sendingRef, applyWithdrawnPromptToDraft, updatePendingSends } = draftBridge;
  const retireRemovedSend = useCallback((scope: string | null, threadId: string, clientId: string) => {
    updatePendingSends(`${scope ?? ''}\u0000${threadId}`, (list) =>
      list.some((entry) => entry.clientId === clientId)
        ? list.filter((entry) => entry.clientId !== clientId)
        : list,
    );
  }, [updatePendingSends]);
  const {
    switchingModel,
    switchingPermission,
    inFlightModelSwitchThreadsRef,
    queuedModelSwitchesRef,
    hasPendingModelSwitch,
    inFlightPermissionSwitchThreadsRef,
    queuedPermissionSwitchesRef,
  } = modelQueue;
  const [removingClientId, setRemovingClientId] = useState<string | null>(null);
  const [steeringClientId, setSteeringClientId] = useState<string | null>(null);
  const [unsentActions, setUnsentActions] = useState<Record<string, UnsentInputMutation>>({});
  const unsentActionsRef = useRef(unsentActions);
  const inputBlockedRef = useRef(inputBlocked);
  inputBlockedRef.current = inputBlocked;
  const uncertainUnsentErrorRef = useRef<
    (UnsentInputMutation & { threadId: string; message: string }) | null
  >(null);
  const pendingTempLockRef = useRef<ReturnType<typeof beginQueueEditLock> | null>(null);
  const editAbortControllerRef = useRef<AbortController | null>(null);
  const uncertainWithdrawalsRef = useRef<Map<string, PendingQueueWithdrawalRecord>>(new Map());
  const reconcilingWithdrawalsRef = useRef<Set<string>>(new Set());
  const reconciledQueueStateRef = useRef<Map<string, string>>(new Map());
  const onGetQueuedInputReceiptRef = useRef(onGetQueuedInputReceipt);
  onGetQueuedInputReceiptRef.current = onGetQueuedInputReceipt;
  const [openQueueMenu, setOpenQueueMenu] = useState<OpenQueueMenuState | null>(null);
  const queueMenuRef = useRef<HTMLDivElement | null>(null);

  useDismissableLayer({
    enabled: openQueueMenu !== null,
    refs: [queueMenuRef],
    isInside: (target) =>
      openQueueMenu !== null &&
      target instanceof Element &&
      target.closest('[data-queue-menu-trigger]')?.getAttribute('data-queue-menu-trigger') ===
        openQueueMenu.clientId,
    escapeCapture: false,
    stopEscapePropagation: false,
    onDismiss: () => setOpenQueueMenu(null),
  });

  useEffect(() => {
    if (!openQueueMenu) return;
    const onClose = () => setOpenQueueMenu(null);
    window.addEventListener('resize', onClose);
    window.addEventListener('scroll', onClose, true);
    return () => {
      window.removeEventListener('resize', onClose);
      window.removeEventListener('scroll', onClose, true);
    };
  }, [openQueueMenu]);

  useEffect(() => {
    if (!openQueueMenu) return;
    if (inputBlocked || !activeThread.executorOnline) {
      setOpenQueueMenu(null);
      return;
    }
    const stillQueued = inputProjection?.pendingQueue.some(
      (item) => item.clientId === openQueueMenu.clientId,
    );
    if (!stillQueued) {
      setOpenQueueMenu(null);
    }
  }, [activeThread.executorOnline, inputBlocked, inputProjection?.pendingQueue, openQueueMenu]);

  const abortAndReleaseTempLock = useCallback((onlyIfNotThreadId?: string) => {
    editAbortControllerRef.current?.abort();
    editAbortControllerRef.current = null;
    const pendingLock = pendingTempLockRef.current;
    if (pendingLock && (onlyIfNotThreadId === undefined || pendingLock.threadId !== onlyIfNotThreadId)) {
      pendingTempLockRef.current = null;
      pendingLock.release();
    }
  }, []);

  const pendingQueueIdsKey = inputProjection
    ? inputProjection.pendingQueue.map((item) => item.clientId).join('\u0000')
    : '';
  const unsentClientIdsKey = (inputProjection?.unsentInputs ?? [])
    .map((entry) => entry.item.clientId)
    .join('\u0000');
  const retainedSeenAtRef = useRef(new Map<string, number>());
  for (const entry of inputProjection?.unsentInputs ?? []) {
    retainedSeenAtRef.current.set(`${activeThread.id}::${entry.item.clientId}`, Date.now());
  }
  const retainedSince = (key: string, since: number) =>
    (retainedSeenAtRef.current.get(key) ?? Number.NEGATIVE_INFINITY) >= since;

  const wasKeptByHost = (threadId: string, clientId: string) =>
    retainedSeenAtRef.current.has(`${threadId}::${clientId}`);

  const discardedUnsentRef = useRef(new Set<string>());
  const wasDiscarded = (threadId: string, clientId: string) =>
    discardedUnsentRef.current.has(`${threadId}::${clientId}`);

  useEffect(() => {
    if (!activeThread.executorOnline) {
      reconciledQueueStateRef.current.clear();
      return;
    }
    if (!onGetQueuedInputReceiptRef.current) return;
    const scope = accountScopeRef.current;
    const stored = loadPendingWithdrawals(scope);
    for (const rec of stored) {
      const key = `${rec.threadId}::${rec.clientId}`;
      if (!uncertainWithdrawalsRef.current.has(key)) {
        uncertainWithdrawalsRef.current.set(key, rec);
      }
    }
    const pendingSet = new Set(pendingQueueIdsKey ? pendingQueueIdsKey.split('\u0000') : []);
    const retireRetained = (key: string, rec: PendingQueueWithdrawalRecord) => {
      uncertainWithdrawalsRef.current.delete(key);
      reconciledQueueStateRef.current.delete(key);
      if (
        !claimWithdrawalConsumption(rec.scope ?? scope, rec.threadId, rec.clientId, rec.withdrawalId)
      ) {
        return;
      }
      for (const att of rec.freshlyUploaded) {
        void api.discardUploadedAttachment(att);
      }
    };
    for (const [key, rec] of uncertainWithdrawalsRef.current.entries()) {
      if (rec.threadId !== activeThread.id) continue;
      if (withdrawingEditClientId === rec.clientId) continue;
      if (retainedSince(key, rec.createdAt)) {
        retireRetained(key, rec);
        continue;
      }
      if (sending || reconcilingWithdrawalsRef.current.has(key)) continue;
      const inQueueNow = pendingSet.has(rec.clientId);
      const stateToken = `${activeThread.id}:${inQueueNow ? 'in' : 'out'}`;
      if (reconciledQueueStateRef.current.get(key) === stateToken) continue;
      reconcilingWithdrawalsRef.current.add(key);
      reconciledQueueStateRef.current.set(key, stateToken);
      void onGetQueuedInputReceiptRef.current(rec.threadId, rec.clientId, {
        hadEditLock: rec.hadEditLock,
        sinceTimestamp: rec.createdAt,
      })
        .then((receipt) => {
          if (uncertainWithdrawalsRef.current.get(key) !== rec) return;
          if (
            retainedSince(key, rec.createdAt) ||
            receipt.inputProjection?.unsentInputs?.some(
              (entry) => entry.item.clientId === rec.clientId,
            )
          ) {
            retireRetained(key, rec);
            return;
          }
          if (receipt.state === 'removed') {
            retireRemovedSend(rec.scope ?? scope, rec.threadId, rec.clientId);
            uncertainWithdrawalsRef.current.delete(key);
            reconciledQueueStateRef.current.delete(key);
            if (
              !claimWithdrawalConsumption(
                rec.scope ?? scope,
                rec.threadId,
                rec.clientId,
                rec.withdrawalId,
              )
            ) {
              return;
            }
            applyWithdrawnPromptToDraft({
              threadId: rec.threadId,
              executorId: rec.executorId,
              scope: rec.scope ?? scope,
              text: rec.text,
              attachments: rec.attachments.map((uploaded) => ({ file: null, uploaded })),
              focusAfter: false,
              fromRecovery: true,
            });
            return;
          }
          if (receipt.state === 'accepted') {
            uncertainWithdrawalsRef.current.delete(key);
            reconciledQueueStateRef.current.delete(key);
            clearPendingWithdrawal(rec.scope ?? scope, rec.threadId, rec.clientId);
            for (const att of rec.freshlyUploaded) {
              void api.discardUploadedAttachment(att);
            }
            return;
          }
          if (receipt.state === 'pending') {
            reconciledQueueStateRef.current.set(key, `${activeThread.id}:in`);
            if (onSetQueuedInputEditLock && accountScopeRef.current === scope) {
              if (rec.editLockId) {
                queueEditUnlock(rec.threadId, rec.clientId, scope, onSetQueuedInputEditLock, rec.editLockId).release();
              } else if (rec.hadEditLock !== false && !rec.legacyUnlockSent) {
                const updated = { ...rec, scope: rec.scope ?? scope, legacyUnlockSent: true };
                uncertainWithdrawalsRef.current.set(key, updated);
                savePendingWithdrawal(updated);
                void onSetQueuedInputEditLock(rec.threadId, rec.clientId, false).catch(() => undefined);
              }
            }
          }
        })
        .catch(() => {
          reconciledQueueStateRef.current.delete(key);
        })
        .finally(() => {
          reconcilingWithdrawalsRef.current.delete(key);
        });
    }
  }, [
    accountScopeRef,
    activeThread.executorOnline,
    activeThread.id,
    pendingQueueIdsKey,
    onSetQueuedInputEditLock,
    unsentClientIdsKey,
    sending,
    withdrawingEditClientId,
    applyWithdrawnPromptToDraft,
    retireRemovedSend,
  ]);

  const composerReadyForEdit = () => {
    if (hasUploadingAttachments || hasFailedAttachments) {
      setSendError(t(hasUploadingAttachments ? 'composer.attachPendingSend' : 'composer.attachFailedSend'));
      return false;
    }
    setInteractionsCollapsed(true);
    return true;
  };

  const handleEditQueuedItem = async (item: QueuedInputItem) => {
    if (
      item.synthetic ||
      item.nonEditable ||
      !onWithdrawQueuedInput ||
      !activeThread.executorOnline ||
      sending ||
      withdrawingEditClientId !== null ||
      removingClientId !== null ||
      steeringClientId !== null
    ) {
      return;
    }
    if (!composerReadyForEdit()) return;
    const targetThreadId = activeThread.id;
    const targetExecutorId = activeThread.executorId;
    const editScope = accountScopeRef.current;
    const pendingToken = onSetQueuedInputEditLock
      ? beginQueueEditLock(targetThreadId, item.clientId, editScope, onSetQueuedInputEditLock)
      : null;
    const lockKey = `${targetThreadId}::${item.clientId}`;
    const priorPending =
      uncertainWithdrawalsRef.current.get(lockKey) ??
      loadPendingWithdrawals(editScope).find(
        (entry) => entry.threadId === targetThreadId && entry.clientId === item.clientId,
      ) ??
      null;
    const abortController = new AbortController();
    editAbortControllerRef.current = abortController;
    let maybeLocked = false;
    let hadEditLock = false;
    let acknowledgedLockId: string | undefined;
    const freshlyUploaded: NaraSerializedAttachment[] = [];
    let keepFreshlyUploaded = false;
    let withdrawalIssued = false;
    let pendingRecord: PendingQueueWithdrawalRecord | null = null;
    setOpenQueueMenu(null);
    setWithdrawingEditClientId(item.clientId);
    setSendError(null);
    try {
      let sourceItem = item;
      if (pendingToken) {
        pendingTempLockRef.current = pendingToken;
        maybeLocked = true;
        let lockedProjection: (ThreadInputProjection & { editLockId?: string }) | null;
        try {
          lockedProjection = await pendingToken.acquisition;
        } catch (lockErr) {
          if (extractErrorCode(lockErr) === 'PRECONDITION_FAILED') {
            maybeLocked = false;
            if (priorPending) {
              uncertainWithdrawalsRef.current.set(lockKey, priorPending);
              reconciledQueueStateRef.current.delete(lockKey);
            }
            if (mountedRef.current && activeThreadIdRef.current === targetThreadId) {
              setSendError(t('queueEdit.taken'));
            }
            return;
          }
          throw lockErr;
        }
        if (
          abortController.signal.aborted ||
          pendingTempLockRef.current !== pendingToken ||
          !mountedRef.current ||
          activeThreadIdRef.current !== targetThreadId ||
          coveredRef.current
        ) {
          return;
        }
        const lockedRow = lockedProjection?.pendingQueue.find(
          (entry) => entry.clientId === item.clientId,
        );
        const isSteeringNow = Boolean(
          lockedProjection?.steeringQueueClientIds?.includes(item.clientId),
        );
        if (
          !lockedRow ||
          isSteeringNow ||
          lockedRow.synthetic ||
          lockedRow.nonEditable ||
          resolveQueuePauseState(lockedProjection).rowsLocked
        ) {
          if (priorPending) {
            uncertainWithdrawalsRef.current.set(lockKey, priorPending);
            reconciledQueueStateRef.current.delete(lockKey);
          }
          const alreadySent = lockedProjection !== null && (!lockedRow || isSteeringNow);
          setSendError(t(alreadySent ? 'queueEdit.sent' : 'queueEdit.failed'));
          return;
        }
        acknowledgedLockId = lockedProjection?.editLockId === pendingToken.editLockId ? pendingToken.editLockId : undefined;
        hadEditLock = Boolean(lockedProjection?.queueEditLocks?.includes(item.clientId));
        sourceItem = lockedRow;
      }

      const preparedAttachments = await captureQueuedAttachments(
        sourceItem.files ?? [],
        targetExecutorId,
        abortController.signal,
        freshlyUploaded,
      );
      if (
        !preparedAttachments ||
        abortController.signal.aborted ||
        (onSetQueuedInputEditLock && pendingTempLockRef.current !== pendingToken) ||
        !mountedRef.current ||
        activeThreadIdRef.current !== targetThreadId ||
        coveredRef.current
      ) {
        return;
      }

      pendingRecord = {
        withdrawalId: randomUuid(),
        editLockId: acknowledgedLockId,
        threadId: targetThreadId,
        executorId: targetExecutorId,
        clientId: sourceItem.clientId,
        text: sourceItem.text,
        attachments: preparedAttachments.map((entry) => entry.uploaded),
        freshlyUploaded: [...freshlyUploaded],
        hadEditLock,
        scope: editScope,
        createdAt: Date.now(),
      };
      savePendingWithdrawal(pendingRecord);
      if (priorPending) {
        uncertainWithdrawalsRef.current.delete(lockKey);
        reconciledQueueStateRef.current.delete(lockKey);
        for (const att of priorPending.freshlyUploaded) {
          void api.discardUploadedAttachment(att);
        }
      }
      withdrawalIssued = true;

      const { removed } = await onWithdrawQueuedInput(targetThreadId, sourceItem.clientId, {
        hadEditLock,
      });
      uncertainWithdrawalsRef.current.delete(lockKey);
      reconciledQueueStateRef.current.delete(lockKey);
      if (!removed) {
        clearPendingWithdrawal(editScope, targetThreadId, sourceItem.clientId);
        if (mountedRef.current && activeThreadIdRef.current === targetThreadId) {
          setSendError(t('queueEdit.sent'));
        }
        return;
      }
      retireRemovedSend(editScope, targetThreadId, sourceItem.clientId);
      maybeLocked = false;
      keepFreshlyUploaded = true;
      if (pendingTempLockRef.current === pendingToken) {
        pendingTempLockRef.current = null;
      }

      if (
        !claimWithdrawalConsumption(
          editScope,
          targetThreadId,
          sourceItem.clientId,
          pendingRecord.withdrawalId,
        )
      ) {
        if (mountedRef.current && activeThreadIdRef.current === targetThreadId) {
          setSendError(t('queueEdit.taken'));
        }
        return;
      }

      applyWithdrawnPromptToDraft({
        threadId: targetThreadId,
        executorId: targetExecutorId,
        scope: editScope,
        text: sourceItem.text,
        attachments: preparedAttachments,
      });
    } catch (err) {
      if (abortController.signal.aborted && !withdrawalIssued) {
        return;
      }
      if (withdrawalIssued && pendingRecord) {
        const alreadyUnconfirmed =
          err &&
          typeof err === 'object' &&
          (err as { code?: unknown }).code === 'WITHDRAWAL_UNCONFIRMED';
        const receipt =
          !alreadyUnconfirmed && onGetQueuedInputReceiptRef.current
            ? await onGetQueuedInputReceiptRef.current(targetThreadId, pendingRecord.clientId, {
                hadEditLock: pendingRecord.hadEditLock,
                sinceTimestamp: pendingRecord.createdAt,
              }).catch(() => null)
            : null;
        const retainedClientId = pendingRecord.clientId;
        const retainedByHost =
          retainedSince(`${targetThreadId}::${retainedClientId}`, pendingRecord.createdAt) ||
          Boolean(
            receipt?.inputProjection?.unsentInputs?.some(
              (entry) => entry.item.clientId === retainedClientId,
            ),
          );
        if (receipt?.state === 'removed' && !retainedByHost) {
          retireRemovedSend(editScope, targetThreadId, retainedClientId);
          uncertainWithdrawalsRef.current.delete(lockKey);
          reconciledQueueStateRef.current.delete(lockKey);
          maybeLocked = false;
          keepFreshlyUploaded = true;
          if (
            claimWithdrawalConsumption(
              editScope,
              targetThreadId,
              pendingRecord.clientId,
              pendingRecord.withdrawalId,
            )
          ) {
            applyWithdrawnPromptToDraft({
              threadId: targetThreadId,
              executorId: targetExecutorId,
              scope: editScope,
              text: pendingRecord.text,
              attachments: pendingRecord.attachments.map((uploaded) => ({ file: null, uploaded })),
            });
          }
          return;
        }
        if (retainedByHost) {
          uncertainWithdrawalsRef.current.delete(lockKey);
          reconciledQueueStateRef.current.delete(lockKey);
          keepFreshlyUploaded = !claimWithdrawalConsumption(
            editScope,
            targetThreadId,
            pendingRecord.clientId,
            pendingRecord.withdrawalId,
          );
        } else if (receipt?.state === 'accepted') {
          clearPendingWithdrawal(editScope, targetThreadId, pendingRecord.clientId);
          uncertainWithdrawalsRef.current.delete(lockKey);
          reconciledQueueStateRef.current.delete(lockKey);
        } else {
          uncertainWithdrawalsRef.current.set(lockKey, pendingRecord);
          if (receipt?.state === 'pending') {
            reconciledQueueStateRef.current.set(lockKey, `${targetThreadId}:in`);
          } else {
            reconciledQueueStateRef.current.delete(lockKey);
          }
          keepFreshlyUploaded = true;
        }
      }
      if (!isCancelledByStop(err) && mountedRef.current && activeThreadIdRef.current === targetThreadId) {
        setSendError(formatErrorMessage(err));
      }
    } finally {
      if (editAbortControllerRef.current === abortController) {
        editAbortControllerRef.current = null;
      }
      if (!keepFreshlyUploaded && freshlyUploaded.length > 0) {
        for (const att of freshlyUploaded) {
          void api.discardUploadedAttachment(att);
        }
      }
      if (pendingTempLockRef.current === pendingToken) {
        pendingTempLockRef.current = null;
      }
      if (maybeLocked) pendingToken?.release();
      else pendingToken?.finish();
      if (mountedRef.current) {
        setWithdrawingEditClientId((prev) => (prev === item.clientId ? null : prev));
      }
    }
  };

  const handleRemoveQueuedItem = async (item: QueuedInputItem) => {
    if (
      !onRemoveQueuedInput ||
      !activeThread.executorOnline ||
      removingClientId !== null ||
      withdrawingEditClientId !== null ||
      steeringClientId !== null
    ) {
      return;
    }
    const targetThreadId = activeThread.id;
    setOpenQueueMenu(null);
    setRemovingClientId(item.clientId);
    setSendError(null);
    try {
      const scope = accountScopeRef.current;
      await onRemoveQueuedInput(item.clientId);
      retireRemovedSend(scope, targetThreadId, item.clientId);
    } catch (err) {
      if (!isCancelledByStop(err) && mountedRef.current && activeThreadIdRef.current === targetThreadId) {
        setSendError(formatErrorMessage(err));
      }
    } finally {
      if (mountedRef.current) {
        setRemovingClientId((prev) => (prev === item.clientId ? null : prev));
      }
    }
  };

  const handleMutateUnsent = async (
    mutation: UnsentInputMutation,
  ): Promise<'applied' | 'unknown' | 'rejected'> => {
    const targetThreadId = activeThread.id;
    if (
      !onMutateUnsentInput ||
      !activeThread.executorOnline ||
      inputProjectionRef.current?.queueInteractionLocks?.some((lock) =>
        lock.startsWith('unsent-retry:'),
      ) ||
      (mutation.action === 'retry' &&
        (inputBlockedRef.current ||
          aborting ||
          switchingModel ||
          switchingPermission ||
          inFlightModelSwitchThreadsRef.current.has(targetThreadId) ||
          queuedModelSwitchesRef.current.has(targetThreadId) ||
          hasPendingModelSwitch?.(targetThreadId) ||
          inFlightPermissionSwitchThreadsRef.current.has(targetThreadId) ||
          queuedPermissionSwitchesRef.current.has(targetThreadId))) ||
      unsentActionsRef.current[targetThreadId]
    ) {
      return 'rejected';
    }
    const action = { ...mutation };
    uncertainUnsentErrorRef.current = null;
    unsentActionsRef.current = { ...unsentActionsRef.current, [targetThreadId]: action };
    setUnsentActions(unsentActionsRef.current);
    setSendError(null);
    if (mutation.action === 'retry') {
      beginSendDispatch?.(targetThreadId);
    }
    try {
      const scope = accountScopeRef.current;
      await onMutateUnsentInput(mutation);
      if (mutation.action === 'delete') {
        discardedUnsentRef.current.add(`${targetThreadId}::${mutation.clientId}`);
        retireRemovedSend(scope, targetThreadId, mutation.clientId);
      }
      if (scope && !isWithdrawing(mutation.clientId)) {
        removeFailedSends(scope, targetThreadId, new Set([mutation.clientId]));
      }
      return 'applied';
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === UNSENT_INPUT_GONE_ERROR_CODE) return 'rejected';
      const latestProjection = inputProjectionRef.current;
      const settledElsewhere =
        isUncertainDeliveryError(err) &&
        activeThreadIdRef.current === targetThreadId &&
        latestProjection !== null &&
        !latestProjection.queueInteractionLocks?.includes(`unsent-retry:${mutation.generation}`) &&
        !latestProjection.unsentInputs?.some(
          (entry) =>
            entry.item.clientId === mutation.clientId && entry.generation === mutation.generation,
        );
      if (
        !isCancelledByStop(err) &&
        !settledElsewhere &&
        mountedRef.current &&
        activeThreadIdRef.current === targetThreadId
      ) {
        const message = formatErrorMessage(err);
        uncertainUnsentErrorRef.current = isUncertainDeliveryError(err)
          ? { threadId: targetThreadId, ...mutation, message }
          : null;
        setSendError(message);
      }
      return isUncertainDeliveryError(err) ? 'unknown' : 'rejected';
    } finally {
      if (unsentActionsRef.current[targetThreadId] === action) {
        const next = { ...unsentActionsRef.current };
        delete next[targetThreadId];
        unsentActionsRef.current = next;
        if (mountedRef.current) setUnsentActions(next);
      }
      if (mutation.action === 'retry') {
        endSendDispatch?.(targetThreadId);
      }
    }
  };

  const handleEditUnsent = async ({ item, generation }: UnsentQueuedInput) => {
    if (
      !onMutateUnsentInput ||
      !activeThread.executorOnline ||
      sendingRef.current ||
      withdrawingEditClientId !== null ||
      unsentActionsRef.current[activeThread.id] ||
      !composerReadyForEdit()
    ) {
      return;
    }
    const threadId = activeThread.id;
    const { executorId } = activeThread;
    const scope = accountScopeRef.current;
    const abortController = new AbortController();
    editAbortControllerRef.current = abortController;
    const freshlyUploaded: NaraSerializedAttachment[] = [];
    let uploadsKept = false;
    let endBackup: (() => void) | null = null;
    setWithdrawingEditClientId(item.clientId);
    setSendError(null);
    try {
      const prepared = await captureQueuedAttachments(
        item.files ?? [],
        executorId,
        abortController.signal,
        freshlyUploaded,
      );
      const stillKept = inputProjectionRef.current?.unsentInputs?.some(
        (entry) => entry.item.clientId === item.clientId && entry.generation === generation,
      );
      if (!stillKept && mountedRef.current && activeThreadIdRef.current === threadId) {
        setSendError(t('queueEdit.sent'));
      }
      if (
        !prepared ||
        !stillKept ||
        abortController.signal.aborted ||
        !mountedRef.current ||
        activeThreadIdRef.current !== threadId ||
        accountScopeRef.current !== scope
      ) {
        return;
      }
      if (scope) {
        endBackup = backUpWithdrawal(scope, threadId, {
          clientId: item.clientId,
          createdAt: Date.now(),
          text: item.text,
          attachments: prepared.map(({ uploaded }) => uploaded),
          deviceId: executorId,
          reason: '',
          uncertain: true,
          hostKept: true,
        });
      }
      const dropBackup = () => {
        if (scope) removeFailedSends(scope, threadId, new Set([item.clientId]));
      };
      const removal = await handleMutateUnsent({
        action: 'delete',
        clientId: item.clientId,
        generation,
      });
      if (removal === 'rejected') {
        dropBackup();
        if (mountedRef.current && activeThreadIdRef.current === threadId) {
          setSendError((current) => current ?? t('queueEdit.failed'));
        }
        return;
      }
      uploadsKept = removal === 'applied' || endBackup !== null;
      if (removal === 'unknown') return;
      if (accountScopeRef.current !== scope) return;
      applyWithdrawnPromptToDraft({
        threadId,
        executorId,
        scope,
        text: item.text,
        attachments: prepared,
      });
      dropBackup();
    } catch {
      if (!abortController.signal.aborted && mountedRef.current && activeThreadIdRef.current === threadId) {
        setSendError(t('composer.attachDownloadFailed'));
      }
    } finally {
      endBackup?.();
      if (editAbortControllerRef.current === abortController) editAbortControllerRef.current = null;
      if (!uploadsKept) {
        for (const attachment of freshlyUploaded) void api.discardUploadedAttachment(attachment);
      }
      if (mountedRef.current) {
        setWithdrawingEditClientId((prev) => (prev === item.clientId ? null : prev));
      }
    }
  };

  useEffect(() => {
    const pending = unsentActionsRef.current[activeThread.id];
    if (!pending || !inputProjection) return;
    const stillRetained = inputProjection.unsentInputs?.some(
      (entry) => entry.item.clientId === pending.clientId && entry.generation === pending.generation,
    );
    if (
      stillRetained ||
      inputProjection.queueInteractionLocks?.includes(`unsent-retry:${pending.generation}`)
    ) {
      return;
    }
    const next = { ...unsentActionsRef.current };
    delete next[activeThread.id];
    unsentActionsRef.current = next;
    setUnsentActions(next);
  }, [activeThread.id, inputProjection]);

  const handleSteerQueuedItem = async (item: QueuedInputItem) => {
    if (
      item.synthetic ||
      item.nonSteerable ||
      !onSteerQueuedInput ||
      !activeThread.executorOnline ||
      inputBlockedRef.current ||
      steeringClientId !== null ||
      withdrawingEditClientId !== null ||
      removingClientId !== null
    ) {
      return;
    }
    if (inputProjection?.steerUnsupported) {
      setSendError(t('thread.steerUnsupportedNotice'));
      return;
    }
    const targetThreadId = activeThread.id;
    setOpenQueueMenu(null);
    setSteeringClientId(item.clientId);
    setSendError(null);
    try {
      const steered = await onSteerQueuedInput(item);
      if (!steered && activeThreadIdRef.current === targetThreadId) {
        setSendError(t('thread.steerUnsupportedNotice'));
      }
    } catch (err) {
      if (!isCancelledByStop(err)) {
        setSendError(formatErrorMessage(err));
      }
    } finally {
      setSteeringClientId((prev) => (prev === item.clientId ? null : prev));
    }
  };

  useEffect(() => {
    const failed = uncertainUnsentErrorRef.current;
    if (
      !failed ||
      failed.threadId !== activeThread.id ||
      !inputProjection ||
      inputProjection.queueInteractionLocks?.includes(`unsent-retry:${failed.generation}`)
    ) {
      return;
    }
    const stillRetained = inputProjection.unsentInputs?.some(
      (entry) => entry.item.clientId === failed.clientId && entry.generation === failed.generation,
    );
    if (stillRetained) return;
    uncertainUnsentErrorRef.current = null;
    setSendError((current) => (current === failed.message ? null : current));
  }, [activeThread.id, inputProjection, setSendError]);

  const retainedSendClientIdRef = useRef<string | null>(null);
  useEffect(() => {
    const pending = pendingSendClientIdRef.current;
    if (!pending) {
      retainedSendClientIdRef.current = null;
      return;
    }
    if (unsentClientIdsKey.split('\u0000').includes(pending)) {
      retainedSendClientIdRef.current = pending;
    }
    if (!sendingRef.current && retainedSendClientIdRef.current === pending) {
      retainedSendClientIdRef.current = null;
      const latest = inputProjectionRef.current;
      const deliveredSince =
        latest?.pendingQueue.some((item) => item.clientId === pending) ||
        latest?.steeringQueueClientIds?.includes(pending) ||
        messagesRef.current.some((m) => m.clientId === pending);
      if (!deliveredSince) invalidatePendingSend();
    }
  }, [
    inputProjectionRef,
    invalidatePendingSend,
    messagesRef,
    pendingSendClientIdRef,
    sending,
    sendingRef,
    unsentClientIdsKey,
  ]);

  const resetForThreadSwitch = useCallback(() => {
    setWithdrawingEditClientId(null);
    setRemovingClientId(null);
    setSteeringClientId(null);
    setOpenQueueMenu(null);
  }, [setWithdrawingEditClientId]);

  return {
    removingClientId,
    steeringClientId,
    unsentActions,
    uncertainUnsentErrorRef,
    unsentClientIdsKey,
    openQueueMenu,
    setOpenQueueMenu,
    queueMenuRef,
    abortAndReleaseTempLock,
    releaseAllEditLocksOnUnmount: abortAndReleaseTempLock,
    resetForThreadSwitch,
    handleEditQueuedItem,
    handleRemoveQueuedItem,
    handleMutateUnsent,
    handleEditUnsent,
    composerReadyForEdit,
    wasKeptByHost,
    wasDiscarded,
    handleSteerQueuedItem,
  };
}
