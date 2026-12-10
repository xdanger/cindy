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
import {
  readSavedDirModelSelection,
  readSavedExecutorFallbackModelSelection,
} from './prefs';
import type {
  ApplyMetaStateFn,
  TranslateFn,
  NewThreadSetters,
} from './types';
import type { NewThreadSharedRefs } from './sharedRefs';

export function useRunnerMetaHandlers({
  accountScope,
  t,
  refs,
  setters,
}: {
  accountScope: string;
  t: TranslateFn;
  refs: NewThreadSharedRefs;
  setters: NewThreadSetters;
}): {
  applyMetaState: ApplyMetaStateFn;
  triggerWorkdirRefresh: (targetExecutorId: string) => void;
} {
  const {
    setRecentDirs,
    setProjectAliases,
    setLoadingWorkdirs,
    setRunnerMeta,
    setModelSelection,
    setRosterLoadError,
  } = setters;
  const applyMetaState = useCallback<ApplyMetaStateFn>(
    (meta, targetExecutorId, opts) => {
      if (refs.activeExecutorId !== targetExecutorId) return;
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
      const source = refs.selectionSource;
      if (source === 'explicit' || source === 'dir-saved') {
        const desired = refs.desiredSelection;
        nextSelection = reconcileModelSelection(desired, nextCatalog, {
          allowFallback: desired === null,
        });
      } else {
        const dirSaved = readSavedDirModelSelection(targetExecutorId, refs.workingDir);
        if (dirSaved) {
          refs.desiredSelection = dirSaved;
          refs.selectionSource = 'dir-saved';
          nextSelection = reconcileModelSelection(dirSaved, nextCatalog, {
            allowFallback: false,
          });
        } else {
          const threadMatch = findLastThreadModelSelectionForDir({
            threads: refs.threads,
            executorId: targetExecutorId,
            workingDir: refs.workingDir,
            catalog: nextCatalog,
          });
          if (threadMatch) {
            refs.desiredSelection = threadMatch;
            refs.selectionSource = 'dir-thread';
            nextSelection = threadMatch;
          } else if (
            (source === 'dir-thread' || source === 'fallback') &&
            refs.desiredSelection &&
            !usesUnavailableSourceCopy(refs.desiredSelection, nextCatalog)
          ) {
            nextSelection = reconcileModelSelection(refs.desiredSelection, nextCatalog, {
              allowFallback: false,
            });
          } else {
            if (
              (source === 'dir-thread' || source === 'fallback') &&
              refs.desiredSelection
            ) {
              rejectedItemIds.add(refs.desiredSelection.itemId);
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
                refs.desiredSelection = pinned;
                refs.selectionSource = 'fallback';
              }
            }
          }
        }
      }
      refs.modelSelection = nextSelection;
      setModelSelection(nextSelection);
      const draftOnTarget = (refs.draftExecutorId || targetExecutorId) === targetExecutorId;
      if (
        draftOnTarget &&
        refs.draftModelSelection &&
        rejectedItemIds.has(refs.draftModelSelection.itemId)
      ) {
        refs.draftModelSelection = null;
      }
      if (
        refs.desiredSelection &&
        rejectedItemIds.has(refs.desiredSelection.itemId)
      ) {
        refs.desiredSelection = null;
        refs.selectionSource = null;
      }
      if (
        rejectedItemIds.size > 0 &&
        accountScope &&
        !refs.suppressDraftSync &&
        !refs.isProjectLaunch &&
        !refs.preserveGlobalDraftDuringRestore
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
            if (refs.activeExecutorId !== targetExecutorId || !aliases) return;
            setProjectAliases(aliases);
          })
          .catch(() => {});
      }
      void api
        .getRunnerWorkdirs(targetExecutorId)
        .then((dirs) => {
          if (refs.activeExecutorId !== targetExecutorId) return;
          setRecentDirs(dirs);
        })
        .catch(() => {})
        .finally(() => {
          if (refs.activeExecutorId === targetExecutorId) {
            setLoadingWorkdirs(false);
          }
        });
    },
    [refs, setLoadingWorkdirs, setProjectAliases, setRecentDirs],
  );

  return { applyMetaState, triggerWorkdirRefresh };
}
