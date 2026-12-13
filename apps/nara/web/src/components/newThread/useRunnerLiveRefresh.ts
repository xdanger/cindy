import { useEffect } from 'react';
import { api } from '../../api';
import {
  findLastThreadModelSelectionForDir,
  reconcileModelSelection,
  usesUnavailableSourceCopy,
  type ModelPickerCatalog,
} from '../../modelPicker';
import { newThreadDraftStore } from '../../newThreadDraftStore';
import type { UnifiedThread } from '../../types';
import { readSavedDirModelSelection } from './prefs';
import type {
  ApplyMetaStateFn,
  OpenComposerPicker,
  NewThreadSetters,
} from './types';
import type { NewThreadSharedRefs } from './sharedRefs';

export function useRunnerLiveRefresh({
  open,
  openPicker,
  accountScope,
  executorId,
  awaitingTargetExecutor,
  threads,
  catalog,
  triggerWorkdirRefresh,
  applyMetaState,
  refs,
  setters,
}: {
  open: boolean;
  openPicker: OpenComposerPicker;
  accountScope: string;
  executorId: string;
  awaitingTargetExecutor: boolean;
  threads: readonly UnifiedThread[];
  catalog: ModelPickerCatalog;
  triggerWorkdirRefresh: (targetExecutorId: string) => void;
  applyMetaState: ApplyMetaStateFn;
  refs: NewThreadSharedRefs;
  setters: NewThreadSetters;
}): void {
  const { setProjectAliases, setLoadingRoster, setModelSelection } = setters;
  useEffect(() => {
    if (!open || openPicker !== 'model' || !executorId || awaitingTargetExecutor) return;
    void api.autoRefreshRunnerModels?.(executorId, 'model-selector-open')?.catch(() => undefined);
  }, [open, openPicker, executorId, awaitingTargetExecutor]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    if (openPicker === 'device') {
      refs.onRefreshRunners?.();
    } else if (openPicker === 'workdir' && executorId) {
      triggerWorkdirRefresh(executorId);
    } else if (openPicker === 'model' && executorId && !refs.loadingRoster) {
      const snap = api.getDeviceConfigSnapshot(executorId);
      const needsPrimary = !snap || !snap.primaryLoaded || snap.hasStalePrimary;
      const needsRemote = !snap || !snap.remoteCatalogsFresh;
      void api.refreshRunnerPluginsForPicker(executorId).catch(() => undefined);
      if (needsPrimary) {
        void api
          .getRunnerMeta(executorId, { onlyStale: true })
          .then((meta) => {
            if (!active || meta.agentsLoadError || !needsRemote) return;
            void api.getRunnerRemoteCatalogs(executorId).catch(() => undefined);
          })
          .catch(() => undefined);
      } else if (needsRemote) {
        void api.getRunnerRemoteCatalogs(executorId).catch(() => undefined);
      }
    }
    return () => {
      active = false;
    };
  }, [open, openPicker, executorId, triggerWorkdirRefresh]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    const onReturn = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        if (accountScope) {
          void newThreadDraftStore.flushCloudSync(accountScope);
        }
        return;
      }
      if (accountScope) {
        if (!api.isDraftCloudSocketConnected(accountScope)) {
          void newThreadDraftStore.pullFromCloud(accountScope);
        }
      }
      if (!executorId) return;
      const snap = api.getDeviceConfigSnapshot(executorId);
      const needsPrimary = !snap || !snap.primaryLoaded || snap.hasStalePrimary;
      const needsRemote = !snap || !snap.remoteCatalogsFresh;
      if (needsPrimary) {
        void api
          .getRunnerMeta(executorId, { onlyStale: true })
          .then((meta) => {
            if (!active || meta.agentsLoadError || !needsRemote) return;
            void api.getRunnerRemoteCatalogs(executorId).catch(() => undefined);
          })
          .catch(() => undefined);
      } else {
        void api.refreshRunnerPluginsIfStale(executorId, 2_000).catch(() => undefined);
        if (
          refs.openPicker === 'workdir' &&
          (!snap || snap.hasStaleWorkdirs || snap.hasStaleProjectAliases)
        ) {
          triggerWorkdirRefresh(executorId);
        } else if (!snap || snap.hasStaleProjectAliases) {
          void api
            .getRunnerProjectAliases(executorId)
            .then((aliases) => {
              if (active && aliases) setProjectAliases(aliases);
            })
            .catch(() => undefined);
        }
        if (!refs.loadingRoster && needsRemote) {
          void api.getRunnerRemoteCatalogs(executorId).catch(() => undefined);
        }
      }
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      active = false;
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [open, accountScope, executorId, triggerWorkdirRefresh]);

  useEffect(() => {
    if (!open || !executorId || awaitingTargetExecutor) return;
    return api.subscribeEvents((event) => {
      if (event.type !== 'device-config' || event.data.deviceId !== executorId) return;
      const snap = api.getDeviceConfigSnapshot(executorId);
      if (!snap) return;
      const isLiveReady = snap.primaryLoaded || snap.coreReady;
      applyMetaState(snap.meta, executorId, { isLive: isLiveReady });
      if (isLiveReady) {
        setLoadingRoster(false);
      }
    });
  }, [open, executorId, awaitingTargetExecutor, applyMetaState]);

  useEffect(() => {
    if (!open || !executorId || catalog.allItems.length === 0) return;
    const source = refs.selectionSource;
    if (source === 'explicit' || source === 'dir-saved') return;
    const dirSaved = readSavedDirModelSelection(executorId, refs.workingDir);
    if (dirSaved) {
      const reconciled = reconcileModelSelection(dirSaved, catalog, { allowFallback: false });
      refs.desiredSelection = dirSaved;
      refs.selectionSource = 'dir-saved';
      refs.modelSelection = reconciled;
      setModelSelection(reconciled);
      return;
    }
    const threadMatch = findLastThreadModelSelectionForDir({
      threads,
      executorId,
      workingDir: refs.workingDir,
      catalog,
    });
    if (!threadMatch) {
      const inferred = refs.modelSelection;
      if (inferred && usesUnavailableSourceCopy(inferred, catalog)) {
        const replacement = reconcileModelSelection(null, catalog);
        refs.desiredSelection = replacement;
        refs.selectionSource = replacement ? 'fallback' : null;
        refs.modelSelection = replacement;
        setModelSelection(replacement);
      }
      return;
    }
    refs.desiredSelection = threadMatch;
    refs.selectionSource = 'dir-thread';
    const prev = refs.modelSelection;
    if (
      prev &&
      prev.itemId === threadMatch.itemId &&
      prev.harness === threadMatch.harness &&
      prev.effort === threadMatch.effort &&
      prev.speed === threadMatch.speed
    ) {
      return;
    }
    refs.modelSelection = threadMatch;
    setModelSelection(threadMatch);
  }, [open, executorId, threads, catalog]);
}
