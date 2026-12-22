import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { api } from '../../api';
import type { NaraSerializedAttachment } from '../../attachments';
import {
  hasDraftContent,
  popStashedDraft,
  pushStashedDraft,
  removeStashedDraft,
  type StashedComposerDraft,
} from '../../composerState';
import {
  deserializeStashedDrafts,
  serializeStashedDrafts,
  threadDraftSync,
} from '../../draftSync';
import { randomUuid } from '../../net/browserCrypto';
import { SEND_RECEIPT_DELAY_MS, type PendingSend } from '../../pendingSends';
import type { ThreadInputProjection, UnifiedThread } from '../../types';
import type { useComposerAttachments } from '../ComposerAttachments';
import type { MarkdownComposerHandle } from '../MarkdownComposer';
import {
  EMPTY_STASHED_DRAFTS,
  type ApplyWithdrawnPromptArgs,
  type InFlightSubmission,
  type ThreadViewProps,
} from './types';
import {
  dispatchToActiveApplyWithdrawn,
  registerActiveApplyWithdrawn,
} from './withdrawalStorage';

type ComposerAttachmentsHandle = ReturnType<typeof useComposerAttachments>;

export interface UseThreadDraftBridgeParams {
  accountScope: string;
  accountScopeRef: MutableRefObject<string>;
  activeThread: UnifiedThread;
  activeThreadIdRef: MutableRefObject<string>;
  mountedRef: MutableRefObject<boolean>;
  composerRef: MutableRefObject<MarkdownComposerHandle | null>;
  attachments: ComposerAttachmentsHandle;
  pendingSendClientIdRef: MutableRefObject<string | null>;
  invalidatePendingSend: () => void;
  focusComposerEnd: () => void;
  inputProjection: ThreadInputProjection | null;
  hasTaskMoveFence: boolean;
  withdrawingEditClientId: string | null;
  setInteractionsCollapsed: Dispatch<SetStateAction<boolean>>;
}

export function useThreadDraftBridge({
  accountScope,
  accountScopeRef,
  activeThread,
  activeThreadIdRef,
  mountedRef,
  composerRef,
  attachments,
  pendingSendClientIdRef,
  invalidatePendingSend,
  focusComposerEnd,
  inputProjection,
  hasTaskMoveFence,
  withdrawingEditClientId,
  setInteractionsCollapsed,
}: UseThreadDraftBridgeParams) {
  const [draft, setDraft] = useState(() =>
    accountScope ? threadDraftSync.getDraft(accountScope, activeThread.id).text : '',
  );
  const [draftVersion, setDraftVersion] = useState(0);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const setLocalDraft = useCallback((nextText: string) => {
    draftRef.current = nextText;
    setDraft(nextText);
  }, []);
  const applyExternalDraft = useCallback((nextText: string, opts?: { force?: boolean }) => {
    const changed = opts?.force === true || nextText !== draftRef.current;
    draftRef.current = nextText;
    setDraft(nextText);
    if (changed) {
      setDraftVersion((v) => v + 1);
    }
  }, []);
  const lastSyncedAttachmentsKeyRef = useRef('');
  const suppressAttachmentsSyncRef = useRef(true);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(sending);
  sendingRef.current = sending;
  const inFlightSubmissionRef = useRef<InFlightSubmission | null>(null);
  const isInFlightSubmission = (
    scope: string | undefined,
    threadId: string,
    synced: { text: string; attachments: readonly NaraSerializedAttachment[] },
  ) => {
    const inFlight = inFlightSubmissionRef.current;
    return Boolean(
      inFlight &&
        inFlight.scope === scope &&
        inFlight.threadId === threadId &&
        inFlight.text === synced.text &&
        inFlight.attachmentsKey === synced.attachments.map((a) => a.path).join('\u0000'),
    );
  };
  const isInFlightSubmissionRef = useRef(isInFlightSubmission);
  isInFlightSubmissionRef.current = isInFlightSubmission;
  const [pendingSends, setPendingSends] = useState<
    Readonly<Record<string, readonly PendingSend[]>>
  >({});
  const historyConfirmedSendsRef = useRef(new Set<string>());
  const updatePendingSends = useCallback(
    (key: string, update: (list: readonly PendingSend[]) => readonly PendingSend[]) => {
      setPendingSends((prev) => {
        const current = prev[key] ?? [];
        const next = update(current);
        if (next === current) return prev;
        const out = { ...prev };
        if (next.length > 0) out[key] = next;
        else delete out[key];
        return out;
      });
    },
    [],
  );
  const [stashedDraftsByThread, setStashedDraftsByThread] = useState<
    Record<string, StashedComposerDraft[]>
  >({});
  const stashedDraftsRef = useRef<Record<string, StashedComposerDraft[]>>(stashedDraftsByThread);
  stashedDraftsRef.current = stashedDraftsByThread;

  const attachmentsItemsRef = useRef(attachments.items);
  attachmentsItemsRef.current = attachments.items;
  const syncReadyAttachmentsRef = useRef(attachments.syncReadyAttachments);
  syncReadyAttachmentsRef.current = attachments.syncReadyAttachments;
  const restoreReadyAttachmentsRef = useRef(attachments.restoreReadyAttachments);
  restoreReadyAttachmentsRef.current = attachments.restoreReadyAttachments;

  useEffect(() => {
    const scope = accountScope;
    const threadId = activeThread.id;
    const executorId = activeThread.executorId;

    if (!scope || !threadId) return;

    const applySyncedDraft = (synced: ReturnType<typeof threadDraftSync.getDraft>) => {
      const attKey = synced.attachments.map((a) => a.path).join('\u0000');
      lastSyncedAttachmentsKeyRef.current = attKey;
      suppressAttachmentsSyncRef.current = true;
      applyExternalDraft(synced.text);
      syncReadyAttachmentsRef.current(synced.attachments, executorId);
      setStashedDraftsByThread((prev) => {
        const nextStashed = deserializeStashedDrafts(synced.stashedDrafts);
        const curList = prev[threadId] ?? EMPTY_STASHED_DRAFTS;
        const same =
          curList.length === nextStashed.length &&
          curList.every((c, i) => c.id === nextStashed[i]?.id && c.text === nextStashed[i]?.text);
        if (same) return prev;
        const next = { ...prev };
        if (nextStashed.length > 0) next[threadId] = nextStashed;
        else delete next[threadId];
        return next;
      });
      queueMicrotask(() => {
        suppressAttachmentsSyncRef.current = false;
      });
    };

    const withoutInFlight = (synced: ReturnType<typeof threadDraftSync.getDraft>) =>
      isInFlightSubmissionRef.current(scope, threadId, synced)
        ? { ...synced, text: '', attachments: [] }
        : synced;
    applySyncedDraft(withoutInFlight(threadDraftSync.getDraft(scope, threadId)));
    return threadDraftSync.subscribe(scope, threadId, (remote) => {
      if (activeThreadIdRef.current !== threadId) return;
      const next = withoutInFlight(remote);
      if (
        next.text !== draftRef.current ||
        next.attachments.map((a) => a.path).join('\u0000') !== lastSyncedAttachmentsKeyRef.current
      ) {
        invalidatePendingSend();
      }
      applySyncedDraft(next);
    });
  }, [accountScope, activeThread.id, activeThread.executorId]);

  const readyAttachmentsKey = attachments.readyAttachments.map((a) => a.path).join('\u0000');
  useEffect(() => {
    if (!accountScope) return;
    if (suppressAttachmentsSyncRef.current) return;
    if (readyAttachmentsKey === lastSyncedAttachmentsKeyRef.current) return;
    lastSyncedAttachmentsKeyRef.current = readyAttachmentsKey;
    threadDraftSync.updateDraft(accountScope, activeThread.id, {
      attachments: attachments.readyAttachments,
    });
  }, [accountScope, activeThread.id, readyAttachmentsKey, attachments.readyAttachments]);

  const restoreTopStashedOrClear = useCallback(
    (
      targetThreadId: string,
      targetExecutorId: string,
      focusAfter = true,
      opts?: { expectedRev?: number | null; scope?: string; hydrateIfDiverged?: boolean },
    ) => {
      const scope = opts?.scope ?? accountScopeRef.current;
      const isViewingTarget = mountedRef.current && activeThreadIdRef.current === targetThreadId;
      if (scope && typeof opts?.expectedRev === 'number') {
        const currentShared = threadDraftSync.getDraft(scope, targetThreadId);
        if (currentShared.rev !== opts.expectedRev) {
          if (opts.hydrateIfDiverged && isViewingTarget) {
            applyExternalDraft(currentShared.text);
            lastSyncedAttachmentsKeyRef.current = currentShared.attachments
              .map((a) => a.path)
              .join('\u0000');
            attachments.syncReadyAttachments(currentShared.attachments, targetExecutorId);
            const nextStashed = deserializeStashedDrafts(currentShared.stashedDrafts);
            setStashedDraftsByThread((prev) => {
              const next = { ...prev };
              if (nextStashed.length > 0) next[targetThreadId] = nextStashed;
              else delete next[targetThreadId];
              return next;
            });
            if (focusAfter) focusComposerEnd();
          }
          return;
        }
      }
      const currentStack = stashedDraftsRef.current[targetThreadId] ?? EMPTY_STASHED_DRAFTS;
      const { restored, remaining } = popStashedDraft(currentStack);
      if (restored) {
        const restoredAtts = restored.attachments.map((a) => a.uploaded);
        if (scope && typeof opts?.expectedRev === 'number') {
          const res = threadDraftSync.updateDraftIfRevisionMatches(
            scope,
            targetThreadId,
            opts.expectedRev,
            {
              text: restored.text,
              attachments: restoredAtts,
              stashedDrafts: serializeStashedDrafts(remaining),
            },
            { immediatePersist: true },
          );
          if (!res.applied) return;
        } else if (scope) {
          threadDraftSync.updateDraft(
            scope,
            targetThreadId,
            {
              text: restored.text,
              attachments: restoredAtts,
              stashedDrafts: serializeStashedDrafts(remaining),
            },
            { immediatePersist: true },
          );
        }
        if (mountedRef.current) {
          setStashedDraftsByThread((prev) => {
            const next = { ...prev };
            if (remaining.length > 0) next[targetThreadId] = remaining;
            else delete next[targetThreadId];
            return next;
          });
        }
        if (isViewingTarget) {
          applyExternalDraft(restored.text);
          lastSyncedAttachmentsKeyRef.current = restoredAtts.map((a) => a.path).join('\u0000');
          attachments.restoreReadyAttachments(restored.attachments, targetExecutorId, {
            reupload: Boolean(restored.reuploadOnRestore),
          });
          if (restored.sendClientId) pendingSendClientIdRef.current = restored.sendClientId;
          if (focusAfter) focusComposerEnd();
        }
      } else {
        if (scope && typeof opts?.expectedRev === 'number') {
          const res = threadDraftSync.updateDraftIfRevisionMatches(
            scope,
            targetThreadId,
            opts.expectedRev,
            { text: '', attachments: [], stashedDrafts: [] },
            { immediatePersist: true },
          );
          if (!res.applied) return;
        } else if (scope) {
          threadDraftSync.updateDraft(
            scope,
            targetThreadId,
            { text: '', attachments: [], stashedDrafts: [] },
            { immediatePersist: true },
          );
        }
        if (isViewingTarget) {
          applyExternalDraft('');
          composerRef.current?.clear();
          lastSyncedAttachmentsKeyRef.current = '';
          attachments.clearAll({ discardRemote: false });
        }
      }
    },
    [
      accountScopeRef,
      activeThreadIdRef,
      attachments,
      composerRef,
      focusComposerEnd,
      mountedRef,
      pendingSendClientIdRef,
    ],
  );

  const applyWithdrawnPromptToDraft = useCallback(
    (opts: ApplyWithdrawnPromptArgs) => {
      const uploadedAttachments = opts.attachments.map((entry) => entry.uploaded);
      const stillViewingTarget = mountedRef.current && activeThreadIdRef.current === opts.threadId;

      if (stillViewingTarget) {
        const currentText = draftRef.current;
        const hasNonReadyAttachments = attachmentsItemsRef.current.some(
          (entry) => entry.status !== 'ready',
        );
        const hasAnyActiveComposerWork =
          currentText.trim().length > 0 || attachmentsItemsRef.current.length > 0;
        if (hasNonReadyAttachments || (opts.fromRecovery && hasAnyActiveComposerWork)) {
          const recoveredStash: StashedComposerDraft = {
            id: randomUuid(),
            text: opts.text,
            attachments: opts.attachments,
            createdAt: Date.now(),
            ...(opts.sendClientId ? { sendClientId: opts.sendClientId } : {}),
            ...(opts.reuploadOnRestore ? { reuploadOnRestore: true } : {}),
          };
          const nextStashed = pushStashedDraft(
            stashedDraftsRef.current[opts.threadId] ?? EMPTY_STASHED_DRAFTS,
            recoveredStash,
          );
          stashedDraftsRef.current = {
            ...stashedDraftsRef.current,
            [opts.threadId]: nextStashed,
          };
          setStashedDraftsByThread((prev) => ({
            ...prev,
            [opts.threadId]: nextStashed,
          }));
          if (opts.scope && !sendingRef.current) {
            threadDraftSync.updateDraft(
              opts.scope,
              opts.threadId,
              { stashedDrafts: serializeStashedDrafts(nextStashed) },
              { immediatePersist: true },
            );
          }
          return;
        }
        const currentReadyAttachments = attachmentsItemsRef.current
          .filter((entry) => entry.status === 'ready' && entry.uploaded !== null)
          .map((entry) => ({ file: entry.file, uploaded: entry.uploaded! }));
        const hadUncertainPendingSend = pendingSendClientIdRef.current !== null;
        let nextStashed = stashedDraftsRef.current[opts.threadId] ?? EMPTY_STASHED_DRAFTS;
        if (hasDraftContent(currentText, currentReadyAttachments)) {
          const stashed: StashedComposerDraft = {
            id: randomUuid(),
            text: currentText,
            attachments: currentReadyAttachments,
            createdAt: Date.now(),
            ...(hadUncertainPendingSend ? { reuploadOnRestore: true } : {}),
          };
          nextStashed = pushStashedDraft(nextStashed, stashed);
          stashedDraftsRef.current = {
            ...stashedDraftsRef.current,
            [opts.threadId]: nextStashed,
          };
          setStashedDraftsByThread((prev) => ({
            ...prev,
            [opts.threadId]: nextStashed,
          }));
        }
        pendingSendClientIdRef.current = null;
        applyExternalDraft(opts.text);
        lastSyncedAttachmentsKeyRef.current = uploadedAttachments.map((a) => a.path).join('\u0000');
        attachmentsItemsRef.current = opts.attachments.map(({ file, uploaded }) => ({
          localId: uploaded.path,
          file,
          name: uploaded.name || uploaded.originalName || 'file',
          size: uploaded.size || file?.size || 0,
          category: uploaded.category,
          previewUrl: null,
          status: 'ready',
          progress: 1,
          error: null,
          uploaded,
          targetDeviceId: opts.executorId,
        }));
        restoreReadyAttachmentsRef.current(opts.attachments, opts.executorId);
        if (opts.scope) {
          threadDraftSync.updateDraft(
            opts.scope,
            opts.threadId,
            {
              text: opts.text,
              attachments: uploadedAttachments,
              stashedDrafts: serializeStashedDrafts(nextStashed),
            },
            { immediatePersist: true },
          );
        }
        if (opts.focusAfter !== false) {
          focusComposerEnd();
        }
      } else if (!mountedRef.current && dispatchToActiveApplyWithdrawn(opts)) {
        return;
      } else if (opts.scope) {
        const existingSynced = threadDraftSync.getDraft(opts.scope, opts.threadId);
        let nextStashed = deserializeStashedDrafts(existingSynced.stashedDrafts);
        if (existingSynced.text.trim() || existingSynced.attachments.length > 0) {
          nextStashed = pushStashedDraft(nextStashed, {
            id: randomUuid(),
            text: existingSynced.text,
            attachments: existingSynced.attachments.map((uploaded) => ({ file: null, uploaded })),
            createdAt: Date.now(),
          });
        }
        threadDraftSync.updateDraft(
          opts.scope,
          opts.threadId,
          {
            text: opts.text,
            attachments: uploadedAttachments,
            stashedDrafts: serializeStashedDrafts(nextStashed),
          },
          { immediatePersist: true },
        );
      }
    },
    [activeThreadIdRef, focusComposerEnd, mountedRef, pendingSendClientIdRef],
  );

  useEffect(() => {
    return registerActiveApplyWithdrawn((opts) => {
      if (!mountedRef.current || activeThreadIdRef.current !== opts.threadId) return false;
      applyWithdrawnPromptToDraft({ ...opts, fromRecovery: true });
      return true;
    });
  }, [activeThreadIdRef, applyWithdrawnPromptToDraft, mountedRef]);

  const handleRestoreStashedDraft = (target: StashedComposerDraft) => {
    if (
      hasTaskMoveFence ||
      sending ||
      withdrawingEditClientId !== null ||
      attachments.hasUploading ||
      attachments.hasFailed
    ) {
      return;
    }
    setInteractionsCollapsed(true);
    const targetThreadId = activeThread.id;
    const currentText = draft;
    const currentReadyAttachments = attachments.items
      .filter((entry) => entry.status === 'ready' && entry.uploaded !== null)
      .map((entry) => ({ file: entry.file, uploaded: entry.uploaded! }));
    const hadUncertainPendingSend = pendingSendClientIdRef.current !== null;
    const withoutTarget = removeStashedDraft(
      stashedDraftsRef.current[targetThreadId] ?? EMPTY_STASHED_DRAFTS,
      target.id,
    );
    const nextStashedList = hasDraftContent(currentText, currentReadyAttachments)
      ? pushStashedDraft(withoutTarget, {
          id: randomUuid(),
          text: currentText,
          attachments: currentReadyAttachments,
          createdAt: Date.now(),
          ...(hadUncertainPendingSend ? { reuploadOnRestore: true } : {}),
        })
      : withoutTarget;
    setStashedDraftsByThread((prev) => {
      const next = { ...prev };
      if (nextStashedList.length > 0) next[targetThreadId] = nextStashedList;
      else delete next[targetThreadId];
      return next;
    });
    pendingSendClientIdRef.current = target.sendClientId ?? null;
    applyExternalDraft(target.text);
    const restoredAtts = target.attachments.map((a) => a.uploaded);
    lastSyncedAttachmentsKeyRef.current = restoredAtts.map((a) => a.path).join('\u0000');
    attachments.restoreReadyAttachments(target.attachments, activeThread.executorId, {
      reupload: Boolean(target.reuploadOnRestore),
    });
    if (accountScopeRef.current) {
      threadDraftSync.updateDraft(
        accountScopeRef.current,
        targetThreadId,
        {
          text: target.text,
          attachments: restoredAtts,
          stashedDrafts: serializeStashedDrafts(nextStashedList),
        },
        { immediatePersist: true },
      );
    }
    focusComposerEnd();
  };

  const handleDiscardStashedDraft = (id: string) => {
    const targetThreadId = activeThread.id;
    const allCurrent = stashedDraftsRef.current;
    const targetList = allCurrent[targetThreadId] ?? EMPTY_STASHED_DRAFTS;
    const discarded = targetList.find((entry) => entry.id === id);
    const remaining = removeStashedDraft(targetList, id);
    setStashedDraftsByThread((prev) => {
      const nextRemaining = removeStashedDraft(prev[targetThreadId] ?? EMPTY_STASHED_DRAFTS, id);
      const next = { ...prev };
      if (nextRemaining.length > 0) next[targetThreadId] = nextRemaining;
      else delete next[targetThreadId];
      return next;
    });
    if (accountScopeRef.current) {
      threadDraftSync.updateDraft(
        accountScopeRef.current,
        targetThreadId,
        { stashedDrafts: serializeStashedDrafts(remaining) },
        { immediatePersist: true },
      );
    }
    if (!discarded || discarded.attachments.length === 0) return;
    const retainedPaths = new Set<string>();
    for (const [tid, list] of Object.entries(allCurrent)) {
      const entries = tid === targetThreadId ? remaining : list;
      for (const entry of entries) {
        for (const att of entry.attachments) {
          if (att.uploaded.path) retainedPaths.add(att.uploaded.path);
        }
      }
    }
    for (const item of attachmentsItemsRef.current) {
      if (item.uploaded?.path) retainedPaths.add(item.uploaded.path);
    }
    for (const queued of [
      ...(inputProjection?.pendingQueue ?? []),
      ...(inputProjection?.unsentInputs ?? []).map((entry) => entry.item),
    ]) {
      for (const file of queued.files ?? []) {
        if (file.path) retainedPaths.add(file.path);
      }
    }
    for (const att of discarded.attachments) {
      if (att.uploaded.pathOrigin === 'desktop-host') continue;
      if (!att.uploaded.path || retainedPaths.has(att.uploaded.path)) continue;
      if (threadDraftSync.isAttachmentInFlight(att.uploaded.path)) continue;
      void api.discardUploadedAttachment({ path: att.uploaded.path }).catch(() => undefined);
    }
  };

  const stashedDrafts = stashedDraftsByThread[activeThread.id] ?? EMPTY_STASHED_DRAFTS;
  const hasAnyStashedDrafts = Object.values(stashedDraftsByThread).some((list) => list.length > 0);

  return {
    draft,
    draftVersion,
    setDraft,
    setLocalDraft,
    applyExternalDraft,
    draftRef,
    lastSyncedAttachmentsKeyRef,
    sending,
    setSending,
    sendingRef,
    inFlightSubmissionRef,
    pendingSends,
    historyConfirmedSendsRef,
    updatePendingSends,
    stashedDrafts,
    stashedDraftsRef,
    hasAnyStashedDrafts,
    attachmentsItemsRef,
    restoreTopStashedOrClear,
    applyWithdrawnPromptToDraft,
    handleRestoreStashedDraft,
    handleDiscardStashedDraft,
  };
}

export function usePendingSendsReconcile({
  accountScope,
  activeThreadId,
  pendingSendKey,
  storedPendingSends,
  retained,
  inputProjection,
  onGetQueuedInputReceipt,
  historyClientIds,
  draftBridge,
}: {
  accountScope: string;
  activeThreadId: string;
  pendingSendKey: string;
  storedPendingSends: readonly PendingSend[] | undefined;
  retained: readonly PendingSend[];
  inputProjection: ThreadInputProjection | null;
  onGetQueuedInputReceipt: ThreadViewProps['onGetQueuedInputReceipt'];
  historyClientIds: ReadonlySet<string>;
  draftBridge: ReturnType<typeof useThreadDraftBridge>;
}) {
  const { updatePendingSends, inFlightSubmissionRef, sendingRef, historyConfirmedSendsRef } =
    draftBridge;
  useEffect(() => {
    if (storedPendingSends && retained !== storedPendingSends) {
      updatePendingSends(pendingSendKey, (list) => list === storedPendingSends ? retained : list);
    }
  }, [pendingSendKey, storedPendingSends, retained, updatePendingSends]);

  const getReceipt = useRef(onGetQueuedInputReceipt);
  getReceipt.current = onGetQueuedInputReceipt;
  const checks = useRef(new Map<string, number>());
  useEffect(() => () => {
    checks.current.forEach((timer) => window.clearTimeout(timer));
    checks.current.clear();
  }, [pendingSendKey]);

  useEffect(() => {
    const waiting = new Set(retained.filter(({ clientId, acked }) =>
      acked && !inputProjection?.pendingQueue.some((item) => item.clientId === clientId) &&
      !inputProjection?.unsentInputs?.some((row) => row.item.clientId === clientId),
    ).map((entry) => entry.clientId));
    for (const [clientId, timer] of checks.current) {
      if (waiting.has(clientId)) continue;
      window.clearTimeout(timer);
      checks.current.delete(clientId);
    }
    const check = (clientId: string) => {
      if (!getReceipt.current || checks.current.has(clientId)) return;
      const schedule = (attempt: number) => {
        const timer = window.setTimeout(async () => {
          const receipt = await getReceipt.current?.(activeThreadId, clientId).catch(() => null);
          if (checks.current.get(clientId) !== timer) return;
          if (receipt?.state === 'removed') {
            updatePendingSends(pendingSendKey, (list) =>
              list.filter((entry) => entry.clientId !== clientId),
            );
          } else if (receipt?.state === 'accepted') {
            updatePendingSends(pendingSendKey, (list) =>
              list.map((entry) => entry.clientId === clientId ? { ...entry, observed: true } : entry),
            );
          } else if (attempt < 2) {
            schedule(attempt + 1);
          } else {
            checks.current.delete(clientId);
          }
        }, SEND_RECEIPT_DELAY_MS * 2 ** attempt);
        checks.current.set(clientId, timer);
      };
      schedule(0);
    };
    if (!waiting.size) return;
    const resumeChecks = () => waiting.forEach(check);
    resumeChecks();
    window.addEventListener('online', resumeChecks);
    return () => window.removeEventListener('online', resumeChecks);
  }, [activeThreadId, pendingSendKey, retained, inputProjection, updatePendingSends]);

  useEffect(() => {
    const inFlight = inFlightSubmissionRef.current;
    if (
      inFlight &&
      sendingRef.current &&
      inFlight.scope === accountScope &&
      inFlight.threadId === activeThreadId &&
      historyClientIds.has(inFlight.clientId)
    ) {
      historyConfirmedSendsRef.current.add(`${pendingSendKey}\u0000${inFlight.clientId}`);
    }
  }, [
    accountScope,
    activeThreadId,
    historyClientIds,
    historyConfirmedSendsRef,
    inFlightSubmissionRef,
    pendingSendKey,
    sendingRef,
  ]);
}
