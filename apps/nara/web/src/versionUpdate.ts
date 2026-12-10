import {
  isDocumentStrictlyVisible as isDocumentVisible,
  openBroadcastChannel,
} from './browserUtils';
import { createIdleReloadScheduler, type IdleReloadScheduler } from './idleReloadScheduler';
import { getDefaultLocalStorage } from './scopedStorage';
import { getNaraShellHost, getObservedVersionBus } from './shellHost';
import {
  createPrewarmRunner,
  fetchVersionManifest,
  prewarmLatestAssets,
  raceBooleanWithTimeout,
} from './versionPrewarm';
import {
  AUTO_RELOAD_MIN_INTERVAL_MS,
  AUTO_RELOAD_ON_UPDATE_KEY,
  AUTO_RELOAD_PREWARM_RETRY_BASE_MS,
  AUTO_RELOAD_SAME_VERSION_COOLDOWN_MS,
  IDLE_AUTO_RELOAD_MS,
  LONG_ABSENCE_RELOAD_MS,
  PREWARM_STALL_TIMEOUT_MS,
  PREWARM_TIMEOUT_MS,
  RELOAD_VISUAL_DELAY_MS,
  SILENT_SWAP_FOREGROUND_IDLE_MS,
  SILENT_SWAP_NOTICE_GRACE_MS,
  UPDATE_LAST_AUTO_RELOAD_KEY,
  UPDATE_LAST_AUTO_SWAP_KEY,
  UPDATE_SYNC_CHANNEL,
  VERSION_POLL_INTERVAL_MS,
  canHotSwapManifest,
  computeRecordCooldownRemainingMs,
  getCurrentBuildVersion,
  getCurrentRuntimeVersion,
  isEditableElementFocused,
  isManifestAlreadyRunning,
  markLastAutoReload,
  markLastReloadAt,
  notifyObservedServerVersion,
  readAutoReloadOnUpdate,
  readDefaultTabStorage,
  readLastAutoReload,
  readLastReloadAt,
  subscribeObservedServerVersion,
  writeAutoReloadOnUpdate,
  type LastAutoReloadRecord,
  type VersionManifest,
  type VersionUpdateController,
  type VersionUpdateControllerOptions,
  type VersionUpdateState,
} from './versionUpdateStorage';

export {
  createIdleReloadScheduler,
  type IdleReloadScheduler,
  type IdleReloadSchedulerOptions,
} from './idleReloadScheduler';
export {
  extractAssetUrlsFromHtml,
  extractBootVersionFromHtml,
  fetchVersionManifest,
  prewarmAssetUrls,
  prewarmLatestAssets,
} from './versionPrewarm';
export {
  AUTO_RELOAD_MIN_INTERVAL_MS,
  AUTO_RELOAD_ON_UPDATE_KEY,
  AUTO_RELOAD_PREWARM_RETRY_BASE_MS,
  AUTO_RELOAD_SAME_VERSION_COOLDOWN_MS,
  IDLE_AUTO_RELOAD_MS,
  LONG_ABSENCE_RELOAD_MS,
  NARA_VERSION_HEADER,
  PREWARM_STALL_TIMEOUT_MS,
  PREWARM_TIMEOUT_MS,
  RELOAD_VISUAL_DELAY_MS,
  SILENT_SWAP_FOREGROUND_IDLE_MS,
  SILENT_SWAP_NOTICE_GRACE_MS,
  UPDATE_LAST_AUTO_RELOAD_KEY,
  UPDATE_LAST_AUTO_SWAP_KEY,
  UPDATE_LAST_RELOAD_KEY,
  VERSION_POLL_INTERVAL_MS,
  getCurrentBuildVersion,
  getCurrentRuntimeVersion,
  installVersionHeaderObserver,
  markLastAutoReload,
  markLastReloadAt,
  notifyObservedServerVersion,
  readAutoReloadOnUpdate,
  readLastAutoReload,
  readLastReloadAt,
  resetObservedServerVersion,
  subscribeObservedServerVersion,
  writeAutoReloadOnUpdate,
  type AutoReloadReason,
  type LastAutoReloadRecord,
  type VersionManifest,
  type VersionUpdateController,
  type VersionUpdateControllerOptions,
  type VersionUpdateState,
  type VersionUpdateStorage,
} from './versionUpdateStorage';

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'touchstart', 'wheel', 'input'] as const;

interface CommitUpdateHooks {
  shouldCommit?: () => boolean;
  mayReloadPage?: () => boolean;
  onSwapped?: () => void;
  onSwapFailed?: () => void;
  onBeforeReload?: () => void;
}

function clearTimer(timer: ReturnType<typeof setTimeout> | null): null {
  if (timer !== null) clearTimeout(timer);
  return null;
}

export function createVersionUpdateController(
  options: VersionUpdateControllerOptions,
): VersionUpdateController {
  const currentVersion = options.currentVersion ?? getCurrentBuildVersion();
  const currentRuntimeVersion = options.runtimeVersion ?? getCurrentRuntimeVersion();
  const shellHost = options.shellHost !== undefined ? options.shellHost : getNaraShellHost();
  const pollIntervalMs = options.pollIntervalMs ?? VERSION_POLL_INTERVAL_MS;
  const idleAutoReloadMs = options.idleAutoReloadMs ?? IDLE_AUTO_RELOAD_MS;
  const longAbsenceReloadMs = options.longAbsenceReloadMs ?? LONG_ABSENCE_RELOAD_MS;
  const autoReloadMinIntervalMs = options.autoReloadMinIntervalMs ?? AUTO_RELOAD_MIN_INTERVAL_MS;
  const autoReloadSameVersionCooldownMs =
    options.autoReloadSameVersionCooldownMs ?? AUTO_RELOAD_SAME_VERSION_COOLDOWN_MS;
  const prewarmStallTimeoutMs = options.prewarmStallTimeoutMs ?? PREWARM_STALL_TIMEOUT_MS;
  const tabStorage =
    options.tabStorage !== undefined ? options.tabStorage : readDefaultTabStorage();
  const fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
  const storage = options.storage !== undefined ? options.storage : getDefaultLocalStorage();
  const now = options.now ?? (() => Date.now());
  const isOnline =
    options.isOnline ?? (() => typeof navigator === 'undefined' || navigator.onLine !== false);
  const reloadFn =
    options.reloadFn ??
    (() => {
      if (typeof window !== 'undefined') {
        window.location.reload();
      }
    });

  const isDev = currentVersion === 'dev' && !options.previewUpdate;
  const initialAutoReloadEnabled =
    options.autoReloadEnabled !== undefined
      ? Boolean(options.autoReloadEnabled)
      : readAutoReloadOnUpdate(storage);

  let state: VersionUpdateState = {
    currentVersion,
    latestVersion: options.previewUpdate ? `${currentVersion}-preview` : null,
    updateAvailable: Boolean(options.previewUpdate),
    noticeVisible: Boolean(options.previewUpdate),
    updating: false,
    prewarmed: false,
    lastCheckedAt: null,
    autoReloadEnabled: initialAutoReloadEnabled,
  };

  let disposed = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let shortcutResetTimer: ReturnType<typeof setTimeout> | null = null;
  let noticeGraceTimer: ReturnType<typeof setTimeout> | null = null;
  let backgroundSwapTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlightCheck: Promise<boolean> | null = null;
  let inFlightManifestFetch: Promise<VersionManifest | null> | null = null;
  let autoReloadInFlight = false;
  let prewarmFailureCount = 0;
  let nextPrewarmRetryAt: number | null = null;
  let channel: BroadcastChannel | null = null;
  let activitySeq = 0;
  let latestManifest: VersionManifest | null = null;
  let lastUserActivityAt = now();
  let hiddenSince: number | null = isDocumentVisible() ? null : now();
  let acknowledgedContentDeploy: string | null = null;

  const emit = () => {
    if (!disposed) {
      options.onStateChange({ ...state });
    }
  };

  const resetPrewarmBackoff = () => {
    prewarmFailureCount = 0;
    nextPrewarmRetryAt = null;
  };

  const fetchManifestCoalesced = (): Promise<VersionManifest | null> => {
    if (!inFlightManifestFetch) {
      const work = fetchVersionManifest(fetchImpl).finally(() => {
        if (inFlightManifestFetch === work) {
          inFlightManifestFetch = null;
        }
      });
      inFlightManifestFetch = work;
    }
    return inFlightManifestFetch;
  };

  const canHotSwapLatest = (): boolean =>
    canHotSwapManifest(shellHost, latestManifest, state.latestVersion, currentRuntimeVersion);

  const isRunningBundles = (manifest: VersionManifest): boolean =>
    isManifestAlreadyRunning(shellHost, manifest, currentRuntimeVersion);

  const mayAutoReloadPage = (): boolean => state.autoReloadEnabled && isDocumentVisible();
  const isAutoApplyAllowed = (): boolean => canHotSwapLatest() || state.autoReloadEnabled;

  const isAutoApplyBlocked = (): boolean => {
    if (options.isBusy() || options.wouldLoseUiState?.()) return true;
    if (state.autoReloadEnabled) return false;
    return (
      isDocumentVisible() &&
      (isEditableElementFocused() || now() - lastUserActivityAt < SILENT_SWAP_FOREGROUND_IDLE_MS)
    );
  };

  const readReloadRecord = () => readLastAutoReload(storage);
  const readApplicableAutoRecord = () =>
    canHotSwapLatest()
      ? readLastAutoReload(tabStorage, UPDATE_LAST_AUTO_SWAP_KEY)
      : readReloadRecord();

  const getRecordCooldownRemainingMs = (record: LastAutoReloadRecord | null): number =>
    computeRecordCooldownRemainingMs(
      record,
      state.latestVersion,
      now(),
      autoReloadSameVersionCooldownMs,
      autoReloadMinIntervalMs,
    );

  const isSameVersionCooldownActive = (): boolean => {
    if (!isAutoApplyAllowed() || !state.updateAvailable || !state.latestVersion) return false;
    const lastAuto = readApplicableAutoRecord();
    if (!lastAuto || lastAuto.version !== state.latestVersion) return false;
    const elapsed = now() - lastAuto.at;
    return elapsed >= 0 && elapsed < autoReloadSameVersionCooldownMs;
  };

  const shouldPollManifest = (): boolean =>
    !state.updateAvailable || isSameVersionCooldownActive();

  const getAutoReloadCooldownRemainingMs = (): number | null => {
    let remaining = 0;
    if (nextPrewarmRetryAt !== null) {
      const retryRemaining = nextPrewarmRetryAt - now();
      if (retryRemaining > 0) {
        remaining = Math.max(remaining, retryRemaining);
      } else {
        nextPrewarmRetryAt = null;
      }
    }
    remaining = Math.max(remaining, getRecordCooldownRemainingMs(readApplicableAutoRecord()));
    return remaining > 0 ? remaining : null;
  };

  const revealNotice = () => {
    noticeGraceTimer = clearTimer(noticeGraceTimer);
    if (disposed || !state.updateAvailable || state.noticeVisible) return;
    state = { ...state, noticeVisible: true };
    emit();
  };

  const prewarmRunner = createPrewarmRunner({
    fetchImpl,
    stallTimeoutMs: prewarmStallTimeoutMs,
    isPrewarmed: () => state.prewarmed,
    isDisabled: () => Boolean(options.previewUpdate),
    isDisposed: () => disposed,
    getHotSwapUrls: () =>
      canHotSwapLatest() && latestManifest?.ui
        ? [latestManifest.ui.entry, ...latestManifest.ui.css]
        : null,
    getExpectedVersion: () => state.latestVersion,
    onSuccess: () => {
      resetPrewarmBackoff();
      state = { ...state, prewarmed: true };
      emit();
      if (state.updateAvailable && !options.previewUpdate) {
        idleScheduler?.notifyUpdateAvailable({ forceReschedule: true });
      }
    },
    onAttemptComplete: () => {
      scheduleBackgroundSwap();
    },
  });

  const commitUpdate = async (
    isAuto: boolean,
    hooks?: CommitUpdateHooks,
  ): Promise<'committed' | 'aborted' | 'failed'> => {
    const mayReloadPage = hooks?.mayReloadPage ?? (() => true);
    let swapFailed = false;
    const giveUp = <T extends 'aborted' | 'failed'>(result: T): T => {
      if (swapFailed) hooks?.onSwapFailed?.();
      return result;
    };

    const targetUi = latestManifest?.ui;
    if (canHotSwapLatest() && shellHost && latestManifest && targetUi) {
      const target = latestManifest;
      const outcome = await shellHost.swapUi({
        version: target.version,
        uiVersion: target.uiVersion,
        ui: targetUi,
        auto: isAuto,
        shouldCommit: hooks?.shouldCommit,
      });
      if (outcome === 'swapped') {
        hooks?.onSwapped?.();
        return 'committed';
      }
      if (outcome === 'aborted') return 'aborted';
      swapFailed = true;
      if (disposed) {
        giveUp('aborted');
        if (isAuto) notifyObservedServerVersion(target.version, target);
        return 'aborted';
      }
    }
    if (!mayReloadPage()) {
      return giveUp(swapFailed ? 'failed' : 'aborted');
    }
    if (isAuto && swapFailed) {
      const navPrewarmOk = await raceBooleanWithTimeout(
        prewarmLatestAssets(fetchImpl, '/', {
          ...(state.latestVersion ? { expectedVersion: state.latestVersion } : {}),
        }),
        PREWARM_TIMEOUT_MS,
      );
      if (disposed) return giveUp('aborted');
      if (!navPrewarmOk) return giveUp('failed');
    }
    if (hooks?.shouldCommit && !hooks.shouldCommit()) {
      return giveUp('aborted');
    }
    if (!mayReloadPage()) {
      return giveUp('failed');
    }
    hooks?.onBeforeReload?.();
    reloadFn();
    return 'committed';
  };

  const applyFetchedManifest = (manifest: VersionManifest, broadcast: boolean): boolean => {
    if (manifest.version !== currentVersion && !isRunningBundles(manifest)) {
      latestManifest = manifest;
      markUpdateDetected(manifest.version, broadcast);
      return true;
    }
    if (manifest.version !== currentVersion) {
      acknowledgeContentOnlyDeploy(manifest);
    } else {
      withdrawPendingUpdate();
    }
    return false;
  };

  const markUpdateDetected = (remoteVersion: string, broadcast = true) => {
    const versionChanged = state.latestVersion !== remoteVersion;
    const previous = state;
    if (versionChanged) {
      prewarmRunner.abort();
      resetPrewarmBackoff();
    }
    state = {
      ...state,
      latestVersion: remoteVersion,
      updateAvailable: true,
      ...(versionChanged ? { prewarmed: false } : {}),
    };
    const noticeVisible =
      previous.noticeVisible || !canHotSwapLatest() || isSameVersionCooldownActive();
    state = { ...state, noticeVisible };
    if (noticeVisible) {
      noticeGraceTimer = clearTimer(noticeGraceTimer);
    } else if (noticeGraceTimer === null) {
      noticeGraceTimer = setTimeout(() => {
        noticeGraceTimer = null;
        revealNotice();
      }, SILENT_SWAP_NOTICE_GRACE_MS);
    }
    if (!previous.updateAvailable || versionChanged || previous.noticeVisible !== noticeVisible) {
      emit();
    }
    const inBackoff = nextPrewarmRetryAt !== null && now() < nextPrewarmRetryAt;
    if (versionChanged || (!state.prewarmed && !inBackoff && isOnline())) {
      void prewarmRunner.ensure();
    }
    idleScheduler?.notifyUpdateAvailable({ forceReschedule: versionChanged });
    scheduleBackgroundSwap();
    if (broadcast && channel) {
      try {
        channel.postMessage({ type: 'update-available', version: remoteVersion });
      } catch {
        return;
      }
    }
  };

  const withdrawPendingUpdate = () => {
    if (!state.updateAvailable) return;
    if (shellHost && !options.previewUpdate && !isDev) {
      const bus = getObservedVersionBus();
      if (bus.lastObserved && bus.lastObserved !== currentVersion) {
        bus.lastObserved = null;
        bus.lastManifest = undefined;
      }
    }
    prewarmRunner.abort();
    noticeGraceTimer = clearTimer(noticeGraceTimer);
    backgroundSwapTimer = clearTimer(backgroundSwapTimer);
    resetPrewarmBackoff();
    latestManifest = null;
    state = {
      ...state,
      latestVersion: null,
      updateAvailable: false,
      noticeVisible: false,
      prewarmed: false,
    };
    emit();
    syncManifestPolling();
  };

  const acknowledgeContentOnlyDeploy = (manifest: VersionManifest) => {
    withdrawPendingUpdate();
    if (acknowledgedContentDeploy === manifest.version) return;
    acknowledgedContentDeploy = manifest.version;
    try {
      options.onContentOnlyDeploy?.();
    } catch {
      return;
    }
  };

  const scheduleBackgroundSwap = (delayMs?: number) => {
    backgroundSwapTimer = clearTimer(backgroundSwapTimer);
    if (
      disposed ||
      isDev ||
      options.previewUpdate ||
      isDocumentVisible() ||
      !state.updateAvailable ||
      !canHotSwapLatest()
    ) {
      return;
    }
    const settleMs = Math.max(0, idleAutoReloadMs - (hiddenSince === null ? 0 : now() - hiddenSince));
    backgroundSwapTimer = setTimeout(() => {
      backgroundSwapTimer = null;
      if (disposed || isDocumentVisible() || !state.updateAvailable || !canHotSwapLatest()) return;
      if (!state.prewarmed && prewarmRunner.isInFlight()) return;
      if (prewarmFailureCount > 0 || !isOnline()) return;
      const cooldown = getAutoReloadCooldownRemainingMs();
      if (cooldown !== null) {
        scheduleBackgroundSwap(cooldown);
        return;
      }
      if (isAutoApplyBlocked()) {
        scheduleBackgroundSwap(idleAutoReloadMs);
        return;
      }
      void triggerReload({ visualDelayMs: 0, auto: true });
    }, Math.max(0, delayMs ?? settleMs));
  };

  const scheduleNextPoll = (delayMs = pollIntervalMs) => {
    pollTimer = clearTimer(pollTimer);
    if (disposed || isDev || !shouldPollManifest() || !isDocumentVisible()) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void checkNow();
    }, Math.max(0, delayMs));
  };

  const syncManifestPolling = () => {
    if (shouldPollManifest()) {
      if (pollTimer === null && !options.previewUpdate) {
        scheduleNextPoll();
      }
    } else {
      pollTimer = clearTimer(pollTimer);
    }
  };

  const checkNow = async (force = false): Promise<boolean> => {
    if (disposed || isDev) return state.updateAvailable;
    if (!force && state.updateAvailable && !isSameVersionCooldownActive()) return true;
    if (inFlightCheck) return inFlightCheck;

    pollTimer = clearTimer(pollTimer);
    inFlightCheck = (async () => {
      const manifest = await fetchManifestCoalesced();
      if (disposed) return false;
      state = { ...state, lastCheckedAt: now() };
      if (manifest && applyFetchedManifest(manifest, true)) {
        return true;
      }
      emit();
      return false;
    })().finally(() => {
      inFlightCheck = null;
      if (shouldPollManifest()) {
        scheduleNextPoll();
      }
    });

    return inFlightCheck;
  };

  const deferAutoAttempt = () => {
    syncManifestPolling();
    idleScheduler?.activity();
    scheduleBackgroundSwap(idleAutoReloadMs);
  };

  const backOffAfterAutoFailure = (revealPrompt: boolean) => {
    prewarmFailureCount += 1;
    const backoffMs = Math.min(
      pollIntervalMs,
      AUTO_RELOAD_PREWARM_RETRY_BASE_MS * 2 ** (prewarmFailureCount - 1),
    );
    nextPrewarmRetryAt = now() + backoffMs;
    idleScheduler?.scheduleRetry(backoffMs);
    if (revealPrompt) revealNotice();
  };

  const runAutoReload = async (): Promise<void> => {
    if (
      autoReloadInFlight ||
      !state.updateAvailable ||
      options.previewUpdate ||
      !isOnline() ||
      !(canHotSwapLatest() || mayAutoReloadPage())
    ) {
      return;
    }
    if (getAutoReloadCooldownRemainingMs() !== null) {
      syncManifestPolling();
      return;
    }
    autoReloadInFlight = true;
    const startActivitySeq = activitySeq;
    try {
      if (prewarmFailureCount > 0) {
        await checkNow(true);
        if (disposed || !state.updateAvailable || !(canHotSwapLatest() || mayAutoReloadPage())) {
          return;
        }
      }
      const targetVersion = state.latestVersion;
      let prewarmSettled = false;
      const prewarmAttempt = prewarmRunner.ensure().then((ok) => {
        prewarmSettled = true;
        return ok;
      });
      const attemptGen = prewarmRunner.getGeneration();
      const prewarmOk = await raceBooleanWithTimeout(prewarmAttempt, PREWARM_TIMEOUT_MS);
      if (disposed || prewarmRunner.getGeneration() !== attemptGen || state.latestVersion !== targetVersion) {
        return;
      }
      if (!isOnline()) return;
      if (!prewarmOk) {
        backOffAfterAutoFailure(prewarmSettled);
        return;
      }
      resetPrewarmBackoff();

      const canStillCommitAuto = () =>
        !disposed &&
        state.latestVersion === targetVersion &&
        (canHotSwapLatest() || mayAutoReloadPage()) &&
        isOnline() &&
        !isAutoApplyBlocked() &&
        activitySeq === startActivitySeq &&
        getAutoReloadCooldownRemainingMs() === null;

      if (state.updating || !canStillCommitAuto()) {
        deferAutoAttempt();
        return;
      }

      const recordAutoSwap = () => {
        if (targetVersion) {
          markLastAutoReload(tabStorage, targetVersion, now(), UPDATE_LAST_AUTO_SWAP_KEY);
        }
      };
      state = { ...state, updating: true };
      emit();
      const outcome = await commitUpdate(true, {
        shouldCommit: canStillCommitAuto,
        mayReloadPage: () =>
          mayAutoReloadPage() && getRecordCooldownRemainingMs(readReloadRecord()) === 0,
        onSwapped: recordAutoSwap,
        onSwapFailed: () => {
          recordAutoSwap();
          revealNotice();
        },
        onBeforeReload: () => {
          const reloadAt = now();
          markLastReloadAt(storage, reloadAt);
          if (targetVersion) {
            markLastAutoReload(storage, targetVersion, reloadAt);
          }
        },
      });
      if (disposed || outcome === 'committed') return;
      state = { ...state, updating: false };
      emit();
      if (outcome === 'failed') {
        backOffAfterAutoFailure(true);
        syncManifestPolling();
      } else {
        deferAutoAttempt();
      }
    } finally {
      autoReloadInFlight = false;
    }
  };

  const triggerReload = async (
    reloadOptions?: { visualDelayMs?: number; auto?: boolean },
  ): Promise<void> => {
    if (disposed || state.updating) return;
    if (reloadOptions?.auto) {
      await runAutoReload();
      return;
    }
    const delayMs = reloadOptions?.visualDelayMs ?? RELOAD_VISUAL_DELAY_MS;
    state = { ...state, updating: true };
    emit();
    const prewarmWithCap = raceBooleanWithTimeout(prewarmRunner.ensure(), PREWARM_TIMEOUT_MS);
    const visualDelay =
      delayMs > 0
        ? new Promise<void>((resolve) => setTimeout(resolve, delayMs))
        : Promise.resolve();
    await Promise.all([prewarmWithCap, visualDelay]);
    if (disposed) return;
    const markManualReload = () => {
      markLastReloadAt(storage, now());
    };
    await commitUpdate(false, { onSwapped: markManualReload, onBeforeReload: markManualReload });
  };

  const applyAutoReloadEnabled = (enabled: boolean, persist: boolean) => {
    if (disposed) return;
    const next = Boolean(enabled);
    if (persist) {
      writeAutoReloadOnUpdate(next, storage);
    }
    if (state.autoReloadEnabled === next) return;
    if (next) resetPrewarmBackoff();
    state = { ...state, autoReloadEnabled: next };
    emit();
    idleScheduler?.setEnabled(isAutoApplyAllowed());
    syncManifestPolling();
  };

  const notifyNativeReloadShortcut = () => {
    if (disposed || !state.noticeVisible || state.updating) return;
    state = { ...state, updating: true };
    emit();
    markLastReloadAt(storage, now());
    shortcutResetTimer = clearTimer(shortcutResetTimer);
    shortcutResetTimer = setTimeout(() => {
      shortcutResetTimer = null;
      if (!disposed && state.updating) {
        state = { ...state, updating: false };
        emit();
      }
    }, 5_000);
  };

  const checkedObservedVersions = new Set<string>();
  const handleObservedServerVersion = (observed: string, manifest?: VersionManifest) => {
    if (
      disposed ||
      observed === currentVersion ||
      observed === state.latestVersion ||
      checkedObservedVersions.has(observed)
    ) {
      return;
    }
    if (checkedObservedVersions.size >= 16) {
      checkedObservedVersions.clear();
    }
    checkedObservedVersions.add(observed);
    if (manifest && manifest.version === observed) {
      applyFetchedManifest(manifest, true);
      return;
    }
    void checkNow(true);
  };

  const unsubscribeObservedVersion =
    !isDev && !options.previewUpdate
      ? subscribeObservedServerVersion(handleObservedServerVersion)
      : null;

  if (!isDev) {
    channel = openBroadcastChannel<{ type?: unknown; version?: unknown } | null>(
      UPDATE_SYNC_CHANNEL,
      (data) => {
        if (
          data?.type !== 'update-available' ||
          typeof data.version !== 'string' ||
          data.version === currentVersion
        ) {
          return;
        }
        const announced = data.version;
        if (!shellHost || latestManifest?.version === announced) {
          markUpdateDetected(announced, false);
          return;
        }
        const pendingAtRequest = state.latestVersion;
        void fetchManifestCoalesced().then((manifest) => {
          if (disposed || state.latestVersion !== pendingAtRequest) return;
          if (manifest && manifest.version !== currentVersion) {
            applyFetchedManifest(manifest, false);
            return;
          }
          markUpdateDetected(announced, false);
        });
      },
    );
  }

  const idleScheduler: IdleReloadScheduler | null = !isDev
    ? createIdleReloadScheduler({
        idleMs: idleAutoReloadMs,
        longAbsenceMs: longAbsenceReloadMs,
        minIntervalMs: null,
        now,
        isEnabled: isAutoApplyAllowed,
        isVisible: isDocumentVisible,
        isBusy: isAutoApplyBlocked,
        isUpdatePending: () => state.updateAvailable && !options.previewUpdate,
        lastReloadAt: () => readLastReloadAt(storage),
        getCooldownRemainingMs: getAutoReloadCooldownRemainingMs,
        checkForUpdate: checkNow,
        onReload: (reason) => {
          if (reason === 'return' && !state.autoReloadEnabled) {
            idleScheduler?.activity();
            return;
          }
          void triggerReload({ visualDelayMs: 0, auto: true });
        },
      })
    : null;

  const initialBus = getObservedVersionBus();
  if (!isDev && !options.previewUpdate && initialBus.lastObserved) {
    handleObservedServerVersion(
      initialBus.lastObserved,
      initialBus.lastManifest as VersionManifest | undefined,
    );
  }

  const onActivity = () => {
    activitySeq += 1;
    lastUserActivityAt = now();
    idleScheduler?.activity();
  };
  const onVisibilityChange = () => {
    activitySeq += 1;
    hiddenSince = isDocumentVisible() ? null : now();
    if (isDocumentVisible()) lastUserActivityAt = now();
    if (!isDocumentVisible()) {
      pollTimer = clearTimer(pollTimer);
    } else if (!isDev && !options.previewUpdate && shouldPollManifest()) {
      const elapsed = state.lastCheckedAt === null ? pollIntervalMs : now() - state.lastCheckedAt;
      if (elapsed >= pollIntervalMs) {
        void checkNow();
      } else {
        scheduleNextPoll(pollIntervalMs - elapsed);
      }
    }
    idleScheduler?.visibilityChanged();
    scheduleBackgroundSwap();
  };
  const onOnline = () => {
    if (disposed || !state.updateAvailable || !isAutoApplyAllowed()) return;
    if (!state.prewarmed) {
      prewarmRunner.abort();
    }
    resetPrewarmBackoff();
    idleScheduler?.scheduleRetry(0);
    scheduleBackgroundSwap();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea && typeof window !== 'undefined' && event.storageArea !== window.localStorage) {
      return;
    }
    if (event.key === null || event.key === AUTO_RELOAD_ON_UPDATE_KEY) {
      applyAutoReloadEnabled(readAutoReloadOnUpdate(storage), false);
    }
    if (event.key === null || event.key === UPDATE_LAST_AUTO_RELOAD_KEY) {
      syncManifestPolling();
      idleScheduler?.notifyUpdateAvailable({ forceReschedule: true });
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage);
    if (idleScheduler) {
      for (const eventName of ACTIVITY_EVENTS) {
        window.addEventListener(eventName, onActivity, { passive: true });
      }
      window.addEventListener('online', onOnline);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibilityChange);
      }
    }
  }

  if (!isDev && !options.previewUpdate) {
    scheduleNextPoll();
  }

  return {
    getState: () => ({ ...state }),
    setAutoReloadEnabled: (enabled) => applyAutoReloadEnabled(enabled, true),
    checkNow,
    triggerReload,
    notifyNativeReloadShortcut,
    dispose() {
      disposed = true;
      unsubscribeObservedVersion?.();
      pollTimer = clearTimer(pollTimer);
      noticeGraceTimer = clearTimer(noticeGraceTimer);
      backgroundSwapTimer = clearTimer(backgroundSwapTimer);
      shortcutResetTimer = clearTimer(shortcutResetTimer);
      prewarmRunner.abort();
      idleScheduler?.dispose();
      if (typeof window !== 'undefined') {
        window.removeEventListener('storage', onStorage);
        if (idleScheduler) {
          for (const eventName of ACTIVITY_EVENTS) {
            window.removeEventListener(eventName, onActivity);
          }
          window.removeEventListener('online', onOnline);
          if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', onVisibilityChange);
          }
        }
      }
      if (channel) {
        try {
          channel.close();
        } catch {
          channel = null;
        }
        channel = null;
      }
    },
  };
}
