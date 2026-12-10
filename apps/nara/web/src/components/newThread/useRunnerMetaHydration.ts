import { useEffect } from 'react';
import { api } from '../../api';
import type { ModelSelectionState } from '../../modelPicker';
import type { SharedPermissionMode } from '../../permissionMode';
import type { RunnerMetaResponse } from '../../types';
import {
  readSavedDirModelSelection,
  readSavedExecutorFallbackModelSelection,
  readSavedWorkingDir,
  resolveDirPermissionPreference,
} from './prefs';
import type {
  ApplyMetaStateFn,
  NewThreadSharedRefs,
  RunnerAliasesSetter,
  StateSetter,
  TranslateFn,
} from './types';

export function useRunnerMetaHydration({
  open,
  accountScope,
  executorId,
  awaitingTargetExecutor,
  rosterReloadNonce,
  applyMetaState,
  t,
  refs,
  setWorkingDir,
  setRosterLoadError,
  setError,
  setRunnerMeta,
  setLoadingRemoteCatalogs,
  setRecentDirs,
  setProjectAliases,
  setModelSelection,
  setHasExplicitDraftPermission,
  setPermissionMode,
  setLoadingRoster,
}: {
  open: boolean;
  accountScope: string;
  executorId: string;
  awaitingTargetExecutor: boolean;
  rosterReloadNonce: number;
  applyMetaState: ApplyMetaStateFn;
  t: TranslateFn;
  refs: NewThreadSharedRefs;
  setWorkingDir: StateSetter<string>;
  setRosterLoadError: StateSetter<string | null>;
  setError: StateSetter<string | null>;
  setRunnerMeta: StateSetter<RunnerMetaResponse | null>;
  setLoadingRemoteCatalogs: StateSetter<boolean>;
  setRecentDirs: StateSetter<string[]>;
  setProjectAliases: RunnerAliasesSetter;
  setModelSelection: StateSetter<ModelSelectionState | null>;
  setHasExplicitDraftPermission: StateSetter<boolean>;
  setPermissionMode: StateSetter<SharedPermissionMode | null>;
  setLoadingRoster: StateSetter<boolean>;
}): void {
  useEffect(() => {
    if (!open || !executorId || awaitingTargetExecutor) return;
    let active = true;
    let liveSettled = false;
    const releaseDevice = api.retainDeviceConfig(executorId);

    refs.prevExecutorIdRef.current = executorId;
    const workdirKey = `${accountScope}::${executorId}`;
    const currentRestoreDraft = refs.restoreDraftRef.current;
    const hasPendingRestoreDraft = Boolean(
      currentRestoreDraft && refs.appliedRestoreNonceRef.current !== currentRestoreDraft.nonce,
    );
    const {
      executorId: propPreferredExec,
      workingDir: propPreferredDir,
    } = refs.preferredTargetPropRef.current;
    const preferredDirForExecutor =
      !hasPendingRestoreDraft &&
      !refs.appliedPreferredWorkdirRef.current &&
      propPreferredDir != null &&
      (!propPreferredExec || executorId === propPreferredExec)
        ? propPreferredDir
        : null;
    const activeProjectDir =
      refs.activePreferredTargetRef.current &&
      refs.activePreferredTargetRef.current.executorId === executorId
        ? refs.activePreferredTargetRef.current.workingDir
        : null;
    let resolvedWorkingDir = refs.workingDirRef.current;
    if (preferredDirForExecutor !== null) {
      refs.appliedPreferredWorkdirRef.current = true;
      refs.activePreferredTargetRef.current = {
        executorId,
        workingDir: preferredDirForExecutor,
      };
      refs.appliedSavedWorkdirKeyRef.current = workdirKey;
      resolvedWorkingDir = preferredDirForExecutor;
      if (refs.workingDirRef.current !== resolvedWorkingDir) {
        refs.workingDirRef.current = resolvedWorkingDir;
        setWorkingDir(resolvedWorkingDir);
      }
    } else if (activeProjectDir !== null) {
      refs.appliedSavedWorkdirKeyRef.current = workdirKey;
      resolvedWorkingDir = activeProjectDir;
      if (refs.workingDirRef.current !== resolvedWorkingDir) {
        refs.workingDirRef.current = resolvedWorkingDir;
        setWorkingDir(resolvedWorkingDir);
      }
    } else if (
      !refs.isProjectLaunchRef.current &&
      refs.draftExecutorIdRef.current &&
      executorId === refs.draftExecutorIdRef.current &&
      refs.draftWorkingDirRef.current !== null
    ) {
      refs.appliedSavedWorkdirKeyRef.current = workdirKey;
      resolvedWorkingDir = refs.draftWorkingDirRef.current;
      if (refs.workingDirRef.current !== resolvedWorkingDir) {
        refs.workingDirRef.current = resolvedWorkingDir;
        setWorkingDir(resolvedWorkingDir);
      }
    } else if (refs.appliedSavedWorkdirKeyRef.current !== workdirKey) {
      refs.appliedSavedWorkdirKeyRef.current = workdirKey;
      resolvedWorkingDir = readSavedWorkingDir(executorId);
      refs.workingDirRef.current = resolvedWorkingDir;
      setWorkingDir(resolvedWorkingDir);
    }

    const draftMatchesTarget =
      !refs.isProjectLaunchRef.current &&
      (!refs.draftExecutorIdRef.current || refs.draftExecutorIdRef.current === executorId);
    const projectExplicitModel = refs.isProjectLaunchRef.current
      ? refs.projectExplicitModelRef.current
      : null;
    const draftModel =
      projectExplicitModel ??
      (refs.draftModelSelectionRef.current && draftMatchesTarget
        ? refs.draftModelSelectionRef.current
        : null);
    const dirSaved = draftModel
      ? null
      : readSavedDirModelSelection(executorId, resolvedWorkingDir);
    const initialSelection =
      draftModel ?? dirSaved ?? readSavedExecutorFallbackModelSelection(accountScope, executorId);
    if (draftModel) {
      refs.desiredSelectionRef.current = draftModel;
      refs.selectionSourceRef.current = 'explicit';
    } else if (dirSaved) {
      refs.desiredSelectionRef.current = dirSaved;
      refs.selectionSourceRef.current = 'dir-saved';
    } else {
      refs.desiredSelectionRef.current = null;
      refs.selectionSourceRef.current = null;
    }
    setRosterLoadError(null);
    setError(null);
    setRunnerMeta(null);
    setLoadingRemoteCatalogs(false);
    setRecentDirs(api.peekCachedRunnerWorkdirs(executorId) ?? []);
    setProjectAliases(api.peekCachedRunnerProjectAliases(executorId));
    refs.modelSelectionRef.current = initialSelection;
    setModelSelection(initialSelection);

    const projectExplicitPerm = refs.isProjectLaunchRef.current
      ? refs.projectExplicitPermRef.current
      : null;
    const draftPerm =
      projectExplicitPerm ??
      (refs.draftPermissionModeRef.current && draftMatchesTarget
        ? refs.draftPermissionModeRef.current
        : null);
    if (draftPerm) {
      refs.permissionSourceRef.current = 'explicit';
      setHasExplicitDraftPermission(true);
      refs.permissionModeRef.current = draftPerm;
      setPermissionMode(draftPerm);
    } else {
      setHasExplicitDraftPermission(false);
      const resolvedPerm = resolveDirPermissionPreference(
        refs.threadsRef.current,
        executorId,
        resolvedWorkingDir,
      );
      refs.permissionSourceRef.current = resolvedPerm.source;
      refs.permissionModeRef.current = resolvedPerm.mode;
      setPermissionMode(resolvedPerm.mode);
    }

    const existingSnap = api.getDeviceConfigSnapshot(executorId);
    const isExplicitRetry = rosterReloadNonce > 0;
    const hasCleanPrimary = Boolean(
      !isExplicitRetry &&
        existingSnap &&
        existingSnap.primaryLoaded &&
        !existingSnap.hasStalePrimary &&
        !existingSnap.meta.agentsLoadError,
    );

    if (hasCleanPrimary && existingSnap) {
      liveSettled = true;
      applyMetaState(existingSnap.meta, executorId, { isLive: true });
      setLoadingRoster(false);
      if (existingSnap.hasStaleProjectAliases) {
        void api
          .getRunnerProjectAliases(executorId)
          .then((aliases) => {
            if (active && aliases) setProjectAliases(aliases);
          })
          .catch(() => undefined);
      }
      if (!existingSnap.remoteCatalogsFresh) {
        setLoadingRemoteCatalogs(true);
        void api
          .getRunnerRemoteCatalogs(executorId)
          .catch(() => undefined)
          .finally(() => {
            if (active) setLoadingRemoteCatalogs(false);
          });
      }
      return () => {
        active = false;
        releaseDevice();
      };
    }

    if (
      !isExplicitRetry &&
      existingSnap &&
      (existingSnap.primaryLoaded || existingSnap.coreReady) &&
      !existingSnap.meta.agentsLoadError
    ) {
      applyMetaState(existingSnap.meta, executorId, { isLive: true });
      setLoadingRoster(false);
    } else {
      setLoadingRoster(true);
      const memCached = api.peekCachedRunnerMeta(executorId);
      if (memCached && !memCached.agentsLoadError) {
        applyMetaState(memCached, executorId, { isLive: false });
      } else {
        void api.getCachedRunnerMeta(executorId).then((cached) => {
          if (!active || liveSettled || !cached || cached.agentsLoadError) return;
          applyMetaState(cached, executorId, { isLive: false });
        });
      }
    }

    const needsRemote = isExplicitRetry || !existingSnap || !existingSnap.remoteCatalogsFresh;
    void api
      .getRunnerMeta(executorId, { onlyStale: !isExplicitRetry })
      .then((meta) => {
        if (!active) return;
        liveSettled = true;
        applyMetaState(meta, executorId, { isLive: true });
        if (!meta.agentsLoadError && needsRemote) {
          setLoadingRemoteCatalogs(true);
          void api
            .getRunnerRemoteCatalogs(executorId)
            .catch(() => undefined)
            .finally(() => {
              if (active) setLoadingRemoteCatalogs(false);
            });
        }
      })
      .catch((err) => {
        if (!active) return;
        liveSettled = true;
        setRosterLoadError(
          t('newThread.errLoadRoster', {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      })
      .finally(() => {
        if (active) {
          setLoadingRoster(false);
        }
      });

    return () => {
      active = false;
      releaseDevice();
    };
  }, [open, accountScope, executorId, awaitingTargetExecutor, rosterReloadNonce, applyMetaState, t]);
}
