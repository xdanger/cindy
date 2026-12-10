import type { AutoReloadReason } from './versionUpdateStorage';

export interface IdleReloadSchedulerOptions {
  idleMs: number;
  longAbsenceMs: number | null;
  minIntervalMs: number | null;
  now?: () => number;
  isEnabled?: () => boolean;
  isVisible: () => boolean;
  isBusy: () => boolean;
  isUpdatePending: () => boolean;
  lastReloadAt: () => number | null;
  getCooldownRemainingMs?: () => number | null;
  checkForUpdate: () => Promise<boolean>;
  onReload: (reason: AutoReloadReason) => void;
}

export interface IdleReloadScheduler {
  activity(): void;
  notifyUpdateAvailable(options?: { forceReschedule?: boolean }): void;
  setEnabled(enabled: boolean): void;
  scheduleRetry(delayMs: number): void;
  visibilityChanged(): void;
  dispose(): void;
}

export function createIdleReloadScheduler(
  options: IdleReloadSchedulerOptions,
): IdleReloadScheduler {
  const now = options.now ?? (() => Date.now());
  const isEnabled = () => (options.isEnabled ? options.isEnabled() : true);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let hiddenAt: number | null = options.isVisible() ? null : now();
  let lastActivityAt = now();
  let disposed = false;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const canSchedule = () =>
    !disposed && isEnabled() && options.isVisible() && options.isUpdatePending();

  const getBlockDelayMs = (): number | null => {
    let remaining = 0;
    if (options.minIntervalMs !== null) {
      const last = options.lastReloadAt();
      if (last !== null) {
        const elapsed = now() - last;
        if (elapsed >= 0 && elapsed < options.minIntervalMs) {
          remaining = Math.max(remaining, options.minIntervalMs - elapsed);
        }
      }
    }
    const customRemaining = options.getCooldownRemainingMs?.() ?? 0;
    if (customRemaining > 0) {
      remaining = Math.max(remaining, customRemaining);
    }
    return remaining > 0 ? remaining : null;
  };

  const scheduleCheck = (delayMs: number) => {
    clearTimer();
    if (!canSchedule()) return;
    timer = setTimeout(() => {
      timer = null;
      if (!canSchedule()) return;
      const remaining = options.idleMs - (now() - lastActivityAt);
      if (remaining > 0) {
        scheduleCheck(Math.min(remaining, options.idleMs));
        return;
      }
      const blockDelay = getBlockDelayMs();
      if (blockDelay !== null) {
        scheduleCheck(blockDelay);
        return;
      }
      if (options.isBusy()) {
        lastActivityAt = now();
        scheduleCheck(options.idleMs);
        return;
      }
      options.onReload('idle');
    }, Math.max(0, delayMs));
  };

  const scheduleAfterIdleAndBlock = (blockDelay: number | null) => {
    scheduleCheck(blockDelay !== null ? Math.max(options.idleMs, blockDelay) : options.idleMs);
  };

  const resetActivity = () => {
    if (disposed) return;
    lastActivityAt = now();
    if (canSchedule()) {
      if (timer === null) {
        scheduleAfterIdleAndBlock(getBlockDelayMs());
      }
    } else {
      clearTimer();
    }
  };

  const armFromCurrentIdle = (forceReschedule = false) => {
    if (!canSchedule()) return;
    if (forceReschedule || timer === null) {
      const idleRemaining = Math.max(0, options.idleMs - (now() - lastActivityAt));
      const blockDelay = getBlockDelayMs() ?? 0;
      scheduleCheck(Math.max(idleRemaining, blockDelay));
    }
  };

  const handleLongAbsenceReturn = async () => {
    if (disposed || !isEnabled()) return;
    const initialBlock = getBlockDelayMs();
    if (options.isBusy() || initialBlock !== null) {
      lastActivityAt = now();
      if (options.isUpdatePending()) {
        scheduleAfterIdleAndBlock(initialBlock);
      }
      return;
    }
    if (options.isUpdatePending()) {
      options.onReload('return');
      return;
    }
    let hasUpdate = false;
    try {
      hasUpdate = await options.checkForUpdate();
    } catch {
      hasUpdate = false;
    }
    if (disposed || !isEnabled() || !options.isVisible()) return;
    const afterCheckBlock = getBlockDelayMs();
    if (hasUpdate && !options.isBusy() && afterCheckBlock === null) {
      options.onReload('return');
    } else if (options.isUpdatePending()) {
      lastActivityAt = now();
      scheduleAfterIdleAndBlock(afterCheckBlock);
    }
  };

  resetActivity();

  return {
    activity: resetActivity,
    notifyUpdateAvailable(notifyOptions) {
      armFromCurrentIdle(Boolean(notifyOptions?.forceReschedule));
    },
    setEnabled(enabled: boolean) {
      if (disposed) return;
      if (!enabled) {
        clearTimer();
        return;
      }
      armFromCurrentIdle(true);
    },
    scheduleRetry(delayMs: number) {
      if (!canSchedule()) return;
      const blockDelay = getBlockDelayMs() ?? 0;
      scheduleCheck(Math.max(delayMs, blockDelay));
    },
    visibilityChanged() {
      if (disposed) return;
      if (!options.isVisible()) {
        clearTimer();
        hiddenAt = now();
        return;
      }
      const absentFor = hiddenAt === null ? 0 : now() - hiddenAt;
      hiddenAt = null;
      if (!isEnabled()) {
        lastActivityAt = now();
        clearTimer();
        return;
      }
      if (options.longAbsenceMs !== null && absentFor >= options.longAbsenceMs) {
        void handleLongAbsenceReturn();
      } else {
        resetActivity();
      }
    },
    dispose() {
      disposed = true;
      clearTimer();
    },
  };
}
