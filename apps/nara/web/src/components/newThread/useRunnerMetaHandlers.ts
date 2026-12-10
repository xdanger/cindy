import { useCallback } from 'react';
import { api } from '../../api';
import {
  buildModelPickerCatalog,
  findLastThreadModelSelectionForDir,
  reconcileModelSelection,
  usesUnavailableSourceCopy,
  type ModelSelectionState,
} from '../../modelPicker';
import { extractVisibleWorkdirs } from '../../net/browserRuntime';
import { newThreadDraftStore } from '../../newThreadDraftStore';
import type { RunnerMetaResponse } from '../../types';
import {
  readSavedDirModelSelection,
  readSavedExecutorFallbackModelSelection,
} from './prefs';
import type {
  ApplyMetaStateFn,
  NewThreadSharedRefs,
  RunnerAliasesSetter,
  StateSetter,
  TranslateFn,
} from './types';

export function useRunnerMetaHandlers({
  accountScope,
  t,
  refs,
  setRecentDirs,
  setProjectAliases,
  setLoadingWorkdirs,
  setRunnerMeta,
  setModelSelection,
  setRosterLoadError,
}: {
  accountScope: string;
  t: TranslateFn;
  refs: NewThreadSharedRefs;
  setRecentDirs: StateSetter<string[]>;
  setProjectAliases: RunnerAliasesSetter;
  setLoadingWorkdirs: StateSetter<boolean>;
  setRunnerMeta: StateSetter<RunnerMetaResponse | null>;
  setModelSelection: StateSetter<ModelSelectionState | null>;
  setRosterLoadError: StateSetter<string | null>;
}): {
  applyMetaState: ApplyMetaStateFn;
  triggerWorkdirRefresh: (targetExecutorId: string) => void;
} {
  const applyMetaState = useCallback<ApplyMetaStateFn>(
    (meta, targetExecutorId, opts) => {
      if (refs.activeExecutorIdRef.current !== targetExecutorId) return;
      setRecentDirs(extractVisibleWorkdirs(meta.workdirs));
      if (meta.projectAliases !== undefined) {
        setProjectAliases(meta.projectAliases);
      }

      if (meta.agentsLoadError) {
        setRosterLoadError(t('newThread.errLoadRoster', { error: meta.agentsLoadError }));
        return;
      }

      setRunnerMeta(meta);
      const nextCatalog = buildModelPickerCatalog(meta);
      let nextSelection: ModelSelectionState | null;
      const rejectedItemIds = new Set<string>();
      const source = refs.selectionSourceRef.current;
      if (source === 'explicit' || source === 'dir-saved') {
        const desired = refs.desiredSelectionRef.current;
        nextSelection = reconcileModelSelection(desired, nextCatalog, {
          allowFallback: desired === null,
        });
      } else {
        const dirSaved = readSavedDirModelSelection(targetExecutorId, refs.workingDirRef.current);
        if (dirSaved) {
          refs.desiredSelectionRef.current = dirSaved;
          refs.selectionSourceRef.current = 'dir-saved';
          nextSelection = reconcileModelSelection(dirSaved, nextCatalog, {
            allowFallback: false,
          });
        } else {
          const threadMatch = findLastThreadModelSelectionForDir({
            threads: refs.threadsRef.current,
            executorId: targetExecutorId,
            workingDir: refs.workingDirRef.current,
            catalog: nextCatalog,
          });
          if (threadMatch) {
            refs.desiredSelectionRef.current = threadMatch;
            refs.selectionSourceRef.current = 'dir-thread';
            nextSelection = threadMatch;
          } else if (
            (source === 'dir-thread' || source === 'fallback') &&
            refs.desiredSelectionRef.current &&
            !usesUnavailableSourceCopy(refs.desiredSelectionRef.current, nextCatalog)
          ) {
            nextSelection = reconcileModelSelection(refs.desiredSelectionRef.current, nextCatalog, {
              allowFallback: false,
            });
          } else {
            if (
              (source === 'dir-thread' || source === 'fallback') &&
              refs.desiredSelectionRef.current
            ) {
              rejectedItemIds.add(refs.desiredSelectionRef.current.itemId);
            }
            const savedExecutorFallback = readSavedExecutorFallbackModelSelection(
              accountScope,
              targetExecutorId,
            );
            const executorFallback =
              savedExecutorFallback &&
              !usesUnavailableSourceCopy(savedExecutorFallback, nextCatalog)
                ? savedExecutorFallback
                : null;
            if (savedExecutorFallback && !executorFallback) {
              rejectedItemIds.add(savedExecutorFallback.itemId);
            }
            nextSelection = reconcileModelSelection(executorFallback, nextCatalog, {
              allowFallback: executorFallback === null,
            });
            if (opts.isLive) {
              const pinned = executorFallback ?? nextSelection;
              if (pinned !== null) {
                refs.desiredSelectionRef.current = pinned;
                refs.selectionSourceRef.current = 'fallback';
              }
            }
          }
        }
      }
      refs.modelSelectionRef.current = nextSelection;
      setModelSelection(nextSelection);
      const draftOnTarget = (refs.draftExecutorIdRef.current || targetExecutorId) === targetExecutorId;
      if (
        draftOnTarget &&
        refs.draftModelSelectionRef.current &&
        rejectedItemIds.has(refs.draftModelSelectionRef.current.itemId)
      ) {
        refs.draftModelSelectionRef.current = null;
      }
      if (
        refs.desiredSelectionRef.current &&
        rejectedItemIds.has(refs.desiredSelectionRef.current.itemId)
      ) {
        refs.desiredSelectionRef.current = null;
        refs.selectionSourceRef.current = null;
      }
      if (
        rejectedItemIds.size > 0 &&
        accountScope &&
        !refs.suppressDraftSyncRef.current &&
        !refs.isProjectLaunchRef.current &&
        !refs.preserveGlobalDraftDuringRestoreRef.current
      ) {
        const draft = newThreadDraftStore.getDraft(accountScope);
        if (
          draft.executorId === targetExecutorId &&
          draft.modelSelection &&
          rejectedItemIds.has(draft.modelSelection.itemId)
        ) {
          newThreadDraftStore.updateDraft(
            accountScope,
            { modelSelection: null },
            { immediatePersist: true },
          );
        }
      }
      if (nextCatalog.allItems.length === 0 && meta.providersLoadError) {
        setRosterLoadError(t('newThread.errLoadRoster', { error: meta.providersLoadError }));
      } else if (opts.isLive) {
        setRosterLoadError(null);
      }
    },
    [
      accountScope,
      t,
      refs,
      setRecentDirs,
      setProjectAliases,
      setRosterLoadError,
      setRunnerMeta,
      setModelSelection,
    ],
  );

  const triggerWorkdirRefresh = useCallback(
    (targetExecutorId: string) => {
      if (!targetExecutorId) return;
      setLoadingWorkdirs(true);
      const snap = api.getDeviceConfigSnapshot(targetExecutorId);
      if (!snap || snap.hasStaleProjectAliases) {
        void api
          .getRunnerProjectAliases(targetExecutorId)
          .then((aliases) => {
            if (refs.activeExecutorIdRef.current !== targetExecutorId || !aliases) return;
            setProjectAliases(aliases);
          })
          .catch(() => {});
      }
      void api
        .getRunnerWorkdirs(targetExecutorId)
        .then((dirs) => {
          if (refs.activeExecutorIdRef.current !== targetExecutorId) return;
          setRecentDirs(dirs);
        })
        .catch(() => {})
        .finally(() => {
          if (refs.activeExecutorIdRef.current === targetExecutorId) {
            setLoadingWorkdirs(false);
          }
        });
    },
    [refs, setLoadingWorkdirs, setProjectAliases, setRecentDirs],
  );

  return { applyMetaState, triggerWorkdirRefresh };
}
