import { useEffect } from 'react';
import { api } from '../../api';
import { normalizeWorkingDirPrefKey } from '../../net/localCache';
import {
  clearSavedWorkingDirIfMatch,
  clearStaleDraftWorkingDir,
  hasAuthoritativeWorkdirsSnapshot,
  isKnownRemovedOrListedWorkdir,
  isWorkdirUnavailable,
  noteKnownListedWorkdirs,
  readSavedDirModelSelection,
  readSavedExecutorFallbackModelSelection,
  readSavedWorkingDir,
  resolveDirPermissionPreference,
} from './prefs';
import type {
  ApplyMetaStateFn,
  TranslateFn,
  NewThreadSetters,
} from './types';
import type { NewThreadSharedRefs } from './sharedRefs';

export function useRunnerMetaHydration({
  open,
  accountScope,
  executorId,
  awaitingTargetExecutor,
  rosterReloadNonce,
  applyMetaState,
  t,
  refs,
  setters,
}: {
  open: boolean;
  accountScope: string;
  executorId: string;
  awaitingTargetExecutor: boolean;
  rosterReloadNonce: number;
  applyMetaState: ApplyMetaStateFn;
  t: TranslateFn;
  refs: NewThreadSharedRefs;
  setters: NewThreadSetters;
}): void {
  const { setWorkingDir, setRosterLoadError, setError, setRunnerMeta, setLoadingRemoteCatalogs, setRecentDirs, setProjectAliases, setLoadingWorkdirs, setWorkdirsIncomplete, setModelSelection, setHasExplicitDraftPermission, setPermissionMode, setLoadingRoster } = setters;
  useEffect(() => {
    if (!open || !executorId || awaitingTargetExecutor) return;
    let active = true;
    let liveSettled = false;
    const releaseDevice = api.retainDeviceConfig(executorId);

    refs.prevExecutorId = executorId;
    const workdirKey = `${accountScope}::${executorId}`;
    const prevWorkdirKey = refs.appliedSavedWorkdirKey;
    const prevWorkingDir = refs.workingDir;
    const currentRestoreDraft = refs.restoreDraft;
    const hasPendingRestoreDraft = Boolean(
      currentRestoreDraft && refs.appliedRestoreNonce !== currentRestoreDraft.nonce,
    );
    const {
      executorId: propPreferredExec,
      workingDir: propPreferredDir,
    } = refs.preferredTargetProp;
    const preferredDirForExecutor =
      !hasPendingRestoreDraft &&
      !refs.appliedPreferredWorkdir &&
      propPreferredDir != null &&
      (!propPreferredExec || executorId === propPreferredExec)
        ? propPreferredDir
        : null;
    const activeProjectDir =
      refs.activePreferredTarget &&
      refs.activePreferredTarget.executorId === executorId
        ? refs.activePreferredTarget.workingDir
        : null;
    const existingSnap = api.getDeviceConfigSnapshot(executorId);
    const workdirsAuthoritative = hasAuthoritativeWorkdirsSnapshot(existingSnap);
    if (workdirsAuthoritative && existingSnap) {
      noteKnownListedWorkdirs(accountScope, executorId, existingSnap.meta.workdirs);
    }
    let clearedRestoredWorkdir = false;
    const filterRestoredWorkdir = (candidate: string): string => {
      if (!candidate.trim() || !workdirsAuthoritative || !existingSnap) return candidate;
      const dropIfAbsent = isKnownRemovedOrListedWorkdir(accountScope, executorId, candidate);
      if (!isWorkdirUnavailable(candidate, existingSnap.meta.workdirs, dropIfAbsent)) {
        return candidate;
      }
      clearedRestoredWorkdir = true;
      clearSavedWorkingDirIfMatch(accountScope, executorId, candidate);
      clearStaleDraftWorkingDir(refs, accountScope, executorId, candidate);
      return '';
    };
    let resolvedWorkingDir = refs.workingDir;
    if (preferredDirForExecutor !== null) {
      refs.appliedPreferredWorkdir = true;
      refs.activePreferredTarget = {
        executorId,
        workingDir: preferredDirForExecutor,
      };
      refs.appliedSavedWorkdirKey = workdirKey;
      refs.workingDirSource = preferredDirForExecutor.trim() ? 'user' : null;
      resolvedWorkingDir = preferredDirForExecutor;
      if (refs.workingDir !== resolvedWorkingDir) {
        refs.workingDir = resolvedWorkingDir;
        setWorkingDir(resolvedWorkingDir);
      }
    } else if (activeProjectDir !== null) {
      refs.appliedSavedWorkdirKey = workdirKey;
      refs.workingDirSource = activeProjectDir.trim() ? 'user' : null;
      resolvedWorkingDir = activeProjectDir;
      if (refs.workingDir !== resolvedWorkingDir) {
        refs.workingDir = resolvedWorkingDir;
        setWorkingDir(resolvedWorkingDir);
      }
    } else if (refs.appliedSavedWorkdirKey === workdirKey && refs.workingDirSource === 'user') {
      resolvedWorkingDir = refs.workingDir;
    } else if (
      !refs.isProjectLaunch &&
      refs.draftExecutorId &&
      executorId === refs.draftExecutorId &&
      refs.draftWorkingDir !== null
    ) {
      refs.appliedSavedWorkdirKey = workdirKey;
      resolvedWorkingDir = filterRestoredWorkdir(refs.draftWorkingDir);
      refs.workingDirSource = resolvedWorkingDir.trim() ? 'draft' : null;
      if (refs.workingDir !== resolvedWorkingDir) {
        refs.workingDir = resolvedWorkingDir;
        setWorkingDir(resolvedWorkingDir);
      }
    } else if (refs.appliedSavedWorkdirKey !== workdirKey) {
      refs.appliedSavedWorkdirKey = workdirKey;
      resolvedWorkingDir = filterRestoredWorkdir(readSavedWorkingDir(executorId));
      refs.workingDirSource = resolvedWorkingDir.trim() ? 'saved' : null;
      refs.workingDir = resolvedWorkingDir;
      setWorkingDir(resolvedWorkingDir);
    }

    const draftMatchesTarget =
      !refs.isProjectLaunch &&
      (!refs.draftExecutorId || refs.draftExecutorId === executorId);
    const projectExplicitModel = refs.isProjectLaunch
      ? refs.projectExplicitModel
      : null;
    const draftModel =
      projectExplicitModel ??
      (refs.draftModelSelection && draftMatchesTarget
        ? refs.draftModelSelection
        : null);
    const dirSaved = draftModel
      ? null
      : readSavedDirModelSelection(executorId, resolvedWorkingDir);
    const initialSelection =
      draftModel ?? dirSaved ?? readSavedExecutorFallbackModelSelection(accountScope, executorId);
    if (draftModel) {
      refs.desiredSelection = draftModel;
      refs.selectionSource = 'explicit';
    } else if (dirSaved) {
      refs.desiredSelection = dirSaved;
      refs.selectionSource = 'dir-saved';
    } else {
      refs.desiredSelection = null;
      refs.selectionSource = null;
    }
    setRosterLoadError(null);
    setError(null);
    setRunnerMeta(null);
    setLoadingRemoteCatalogs(false);
    setRecentDirs(api.peekCachedRunnerWorkdirs(executorId) ?? []);
    setProjectAliases(api.peekCachedRunnerProjectAliases(executorId));
    setLoadingWorkdirs(Boolean(existingSnap?.workdirsLoading));
    setWorkdirsIncomplete(
      Boolean(existingSnap?.workdirsIncomplete || existingSnap?.meta.workdirsLoadError),
    );
    refs.modelSelection = initialSelection;
    setModelSelection(initialSelection);

    const projectExplicitPerm = refs.isProjectLaunch
      ? refs.projectExplicitPerm
      : null;
    if (clearedRestoredWorkdir && draftMatchesTarget) {
      refs.draftPermissionMode = null;
    }
    const draftPerm = clearedRestoredWorkdir
      ? null
      : (projectExplicitPerm ??
        (refs.draftPermissionMode && draftMatchesTarget ? refs.draftPermissionMode : null));
    if (draftPerm) {
      refs.permissionSource = 'explicit';
      setHasExplicitDraftPermission(true);
      refs.permissionMode = draftPerm;
      setPermissionMode(draftPerm);
    } else if (
      !clearedRestoredWorkdir &&
      refs.permissionSource === 'retry' &&
      prevWorkdirKey === workdirKey &&
      normalizeWorkingDirPrefKey(prevWorkingDir) === normalizeWorkingDirPrefKey(resolvedWorkingDir)
    ) {
      setHasExplicitDraftPermission(
        refs.permissionMode !== null && refs.permissionMode !== 'auto',
      );
    } else {
      setHasExplicitDraftPermission(false);
      const resolvedPerm = resolveDirPermissionPreference(
        refs.threads,
        executorId,
        resolvedWorkingDir,
      );
      refs.permissionSource = resolvedPerm.source;
      refs.permissionMode = resolvedPerm.mode;
      setPermissionMode(resolvedPerm.mode);
    }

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
