import { useEffect } from 'react';
import { api } from '../../api';
import {
  findLastThreadModelSelectionForDir,
  reconcileModelSelection,
  usesUnavailableSourceCopy,
  type ModelPickerCatalog,
  type ModelSelectionState,
} from '../../modelPicker';
import { newThreadDraftStore } from '../../newThreadDraftStore';
import type { UnifiedThread } from '../../types';
import { readSavedDirModelSelection } from './prefs';
import type {
  ApplyMetaStateFn,
  NewThreadSharedRefs,
  OpenComposerPicker,
  RunnerAliasesSetter,
  StateSetter,
} from './types';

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
  setProjectAliases,
  setLoadingRoster,
  setModelSelection,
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
  setProjectAliases: RunnerAliasesSetter;
  setLoadingRoster: StateSetter<boolean>;
  setModelSelection: StateSetter<ModelSelectionState | null>;
}): void {
  useEffect(() => {
    if (!open) return;
    let active = true;
    if (openPicker === 'device') {
      refs.onRefreshRunnersRef.current?.();
    } else if (openPicker === 'workdir' && executorId) {
      triggerWorkdirRefresh(executorId);
    } else if (openPicker === 'model' && executorId && !refs.loadingRosterRef.current) {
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
          refs.openPickerRef.current === 'workdir' &&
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
        if (!refs.loadingRosterRef.current && needsRemote) {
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
    const source = refs.selectionSourceRef.current;
    if (source === 'explicit' || source === 'dir-saved') return;
    const dirSaved = readSavedDirModelSelection(executorId, refs.workingDirRef.current);
    if (dirSaved) {
      const reconciled = reconcileModelSelection(dirSaved, catalog, { allowFallback: false });
      refs.desiredSelectionRef.current = dirSaved;
      refs.selectionSourceRef.current = 'dir-saved';
      refs.modelSelectionRef.current = reconciled;
      setModelSelection(reconciled);
      return;
    }
    const threadMatch = findLastThreadModelSelectionForDir({
      threads,
      executorId,
      workingDir: refs.workingDirRef.current,
      catalog,
    });
    if (!threadMatch) {
      const inferred = refs.modelSelectionRef.current;
      if (inferred && usesUnavailableSourceCopy(inferred, catalog)) {
        const replacement = reconcileModelSelection(null, catalog);
        refs.desiredSelectionRef.current = replacement;
        refs.selectionSourceRef.current = replacement ? 'fallback' : null;
        refs.modelSelectionRef.current = replacement;
        setModelSelection(replacement);
      }
      return;
    }
    refs.desiredSelectionRef.current = threadMatch;
    refs.selectionSourceRef.current = 'dir-thread';
    const prev = refs.modelSelectionRef.current;
    if (
      prev &&
      prev.itemId === threadMatch.itemId &&
      prev.harness === threadMatch.harness &&
      prev.effort === threadMatch.effort &&
      prev.speed === threadMatch.speed
    ) {
      return;
    }
    refs.modelSelectionRef.current = threadMatch;
    setModelSelection(threadMatch);
  }, [open, executorId, threads, catalog]);
}
