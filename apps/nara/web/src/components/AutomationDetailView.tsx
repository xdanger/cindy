import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { isDeterministicRemoteRefusalError } from '@cindy/device-link';
import { isAccessRevokedRemoteError } from '@cindy/maker-shared/device-link-contract';
import { formatCompactTokens } from '@cindy/maker-shared/usage-format';
import {
  AlertCircle,
  ArrowUpRight,
  CheckCircle2,
  ChevronRight,
  Clock,
  Copy,
  FolderClosed,
  Pencil,
  Play,
  SkipForward,
  Trash2,
} from 'lucide-react';
import { api } from '../api';
import type { RunnerDevice, RunScheduleNowResult, ScheduleRunEntry, UnifiedSchedule } from '../types';
import { formatAutomationDisplayName, useI18n } from '../i18n';
import { useMinuteClock } from '../useMinuteClock';
import {
  extractErrorCode,
  isDeviceMissingChannelError,
  isExplicitUnsupportedChannelError,
  isUnsupportedChannelError,
} from '../net/channelErrors';
import {
  formatAbsoluteScheduleTime,
  formatRelativeScheduleTime,
  formatScheduleCadence,
  formatScheduleRunDuration,
  schedulePendingReadCount,
  summarizeScheduleRuns,
} from '../schedules';
import {
  describeScheduleRunFailure,
  describeScheduleRunPrecheck,
  describeScheduleRunSkip,
  latestUnrecoveredFailedRun,
} from '../scheduleFailureReason';
import { AutomationsOverview } from './AutomationsOverview';
import { AutomationTitle } from './automation/AutomationTitle';
import { DeleteRunDialog } from './automation/DeleteRunDialog';
import { useScheduleHold } from './automation/useScheduleHold';
import { MarkdownProse } from './MarkdownProse';
import { formatTurnCostMoney } from './MessageActionBar';
import { Spinner } from './Spinner';

interface ScopedRunsState {
  scheduleId: string | null;
  items: ScheduleRunEntry[];
  loading: boolean;
}

const SCHEDULE_RUN_HISTORY_LIMIT = 30;
const TRANSIENT_MARK_READ_RETRY_MS = 25_000;
const MAX_TRANSIENT_MARK_READ_RETRIES = 1;

interface MarkReadVisitState {
  scheduleId: string | null;
  prevExecutorOnline: boolean;
  unreadCount: number;
  connectionGen: number;
  attemptGen: number;
  mounted: boolean;
  inFlight: { token: symbol; attemptGen: number } | null;
  retryAfterInFlight: boolean;
  latchedUnreadCount: number | null;
  permanentlyBlocked: boolean;
  transientRetriesUsed: number;
  retryTimerId: ReturnType<typeof setTimeout> | null;
}

function clearMarkReadRetryTimer(visit: MarkReadVisitState): void {
  if (visit.retryTimerId !== null) {
    clearTimeout(visit.retryTimerId);
    visit.retryTimerId = null;
  }
}

function scheduleMarkReadRetry(
  visit: MarkReadVisitState,
  targetId: string,
  attemptGen: number,
  trigger: () => void,
): void {
  clearMarkReadRetryTimer(visit);
  visit.retryTimerId = setTimeout(() => {
    visit.retryTimerId = null;
    if (!visit.mounted || visit.scheduleId !== targetId || visit.attemptGen !== attemptGen) return;
    visit.latchedUnreadCount = null;
    trigger();
  }, TRANSIENT_MARK_READ_RETRY_MS);
}

function isPermanentScheduleReadError(error: unknown): boolean {
  if (
    isDeterministicRemoteRefusalError(error) ||
    isUnsupportedChannelError(error) ||
    isDeviceMissingChannelError(error) ||
    isExplicitUnsupportedChannelError(error) ||
    isAccessRevokedRemoteError(error)
  ) {
    return true;
  }
  const code = extractErrorCode(error) ?? '';
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /\b(?:DEVICE_LINK_)?(?:CHANNEL_NOT_ALLOWED|REMOTE_DISABLED|CONTROL_DISABLED)\b/.test(
    `${code} ${message}`,
  );
}

export function AutomationDetailView({
  schedule,
  schedules = [],
  scheduleNotFound = false,
  loading = false,
  allowMarkRead = false,
  isMobile = false,
  leadingControl,
  onSelectSchedule,
  onTogglePause,
  onRunNow,
  onDelete,
  onMarkRead,
  onScheduleHydrated,
  onLatestRunLoaded,
  onOpenThread,
  onBackToList,
  runners,
  onCreate,
  onEdit,
  onDuplicate,
}: {
  schedule: UnifiedSchedule | null;
  schedules?: readonly UnifiedSchedule[];
  scheduleNotFound?: boolean;
  loading?: boolean;
  allowMarkRead?: boolean;
  isMobile?: boolean;
  leadingControl?: ReactNode;
  onSelectSchedule?: (schedule: UnifiedSchedule) => void;
  onTogglePause: (schedule: UnifiedSchedule) => Promise<void>;
  onRunNow: (schedule: UnifiedSchedule) => Promise<RunScheduleNowResult>;
  onDelete: (schedule: UnifiedSchedule) => Promise<void>;
  onMarkRead: (schedule: UnifiedSchedule) => Promise<void>;
  onScheduleHydrated?: (schedule: UnifiedSchedule) => void;
  onLatestRunLoaded?: (
    scheduleId: string,
    latest: ScheduleRunEntry,
    runs?: readonly ScheduleRunEntry[],
    limit?: number,
  ) => void;
  onOpenThread: (threadId: string) => void;
  onBackToList: () => void;
  runners?: readonly RunnerDevice[];
  onCreate?: (templateId?: string) => void;
  onEdit?: (schedule: UnifiedSchedule) => void;
  onDuplicate?: (schedule: UnifiedSchedule) => void;
}) {
  const { t, locale } = useI18n();
  const translateFn = t as (k: string, p?: Record<string, string | number>) => string;
  // Schedule times can be in the future, so format against the live wall time; the clock only re-renders.
  useMinuteClock();
  const [runsState, setRunsState] = useState<ScopedRunsState>({
    scheduleId: null,
    items: [],
    loading: false,
  });
  const [busyAction, setBusyAction] = useState<'toggle' | 'run' | 'delete' | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmPauseInflight, setConfirmPauseInflight] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [failuresFor, setFailuresFor] = useState<string | null>(null);
  const [runToDelete, setRunToDelete] = useState<ScheduleRunEntry | null>(null);
  const hold = useScheduleHold(schedule);
  const [markReadRetryRevision, setMarkReadRetryRevision] = useState(0);
  const scheduleRef = useRef(schedule);
  const onMarkReadRef = useRef(onMarkRead);
  const markReadVisitRef = useRef<MarkReadVisitState>({
    scheduleId: null,
    prevExecutorOnline: false,
    unreadCount: 0,
    connectionGen: 0,
    attemptGen: 0,
    mounted: false,
    inFlight: null,
    retryAfterInFlight: false,
    latchedUnreadCount: null,
    permanentlyBlocked: false,
    transientRetriesUsed: 0,
    retryTimerId: null,
  });

  const scheduleId = schedule?.id ?? null;
  const executorId = schedule?.executorId ?? null;
  const executorOnline = schedule?.executorOnline ?? false;
  const unreadCount = schedule ? schedulePendingReadCount(schedule) : 0;
  const lastFiredAt = schedule?.lastFiredAt ?? null;
  const latestRunStatus = schedule?.latestRunStatus ?? null;
  const isRunning = schedule?.running ?? false;
  const isSummaryOnly = schedule?.summaryOnly === true;

  useEffect(() => {
    setConfirmDelete(false);
    setConfirmPauseInflight(null);
    setActionError(null);
    setActionNotice(null);
    setRunToDelete(null);
  }, [scheduleId]);

  // Hydrate full schedule prompt & hook metadata when viewing a summary-only schedule.
  useEffect(() => {
    if (!scheduleId || !isSummaryOnly || !executorOnline) return;
    let cancelled = false;
    void api
      .getSchedule(scheduleId)
      .then((full) => {
        if (!cancelled && full) onScheduleHydrated?.(full);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [scheduleId, isSummaryOnly, executorOnline, onScheduleHydrated]);

  useEffect(() => {
    if (!scheduleId) {
      setRunsState({ scheduleId: null, items: [], loading: false });
      return;
    }
    if (!executorOnline) {
      setRunsState((prev) =>
        prev.scheduleId === scheduleId
          ? { ...prev, loading: false }
          : { scheduleId, items: [], loading: false },
      );
      return;
    }
    let cancelled = false;
    setRunsState((prev) =>
      prev.scheduleId === scheduleId
        ? { ...prev, loading: true }
        : { scheduleId, items: [], loading: true },
    );
    void api
      .listScheduleRuns(scheduleId, SCHEDULE_RUN_HISTORY_LIMIT)
      .then((list) => {
        if (cancelled) return;
        setRunsState({ scheduleId, items: list, loading: false });
        if (list[0]) {
          onLatestRunLoaded?.(scheduleId, list[0], list, SCHEDULE_RUN_HISTORY_LIMIT);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setRunsState((prev) =>
          prev.scheduleId === scheduleId
            ? { ...prev, loading: false }
            : { scheduleId, items: [], loading: false },
        );
      });
    return () => {
      cancelled = true;
    };
  }, [scheduleId, executorOnline, lastFiredAt, latestRunStatus, isRunning, onLatestRunLoaded]);

  useEffect(() => {
    scheduleRef.current = schedule;
    onMarkReadRef.current = onMarkRead;
  });

  useEffect(() => {
    const visit = markReadVisitRef.current;
    visit.mounted = true;
    return () => {
      clearMarkReadRetryTimer(visit);
      visit.mounted = false;
      visit.connectionGen += 1;
      visit.attemptGen += 1;
      visit.inFlight = null;
      visit.retryAfterInFlight = false;
      visit.latchedUnreadCount = null;
      visit.permanentlyBlocked = false;
      visit.transientRetriesUsed = 0;
    };
  }, []);

  useEffect(() => {
    if (!scheduleId || !executorId) return;
    return api.subscribeEvents((event) => {
      if (event.type !== 'presence') return;
      const data = event.data as {
        deviceId?: unknown;
        online?: unknown;
        remoteControlEnabled?: unknown;
        becameConnectable?: unknown;
      } | null;
      if (!data || data.deviceId !== executorId) return;
      if (!data.online || !data.remoteControlEnabled || !data.becameConnectable) return;
      const visit = markReadVisitRef.current;
      if (!visit.mounted || visit.scheduleId !== scheduleId) return;
      if (!visit.inFlight && visit.latchedUnreadCount === null && !visit.permanentlyBlocked) return;
      clearMarkReadRetryTimer(visit);
      visit.connectionGen += 1;
      visit.attemptGen += 1;
      visit.latchedUnreadCount = null;
      visit.permanentlyBlocked = false;
      visit.transientRetriesUsed = 0;
      if (visit.inFlight) {
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          visit.retryAfterInFlight = true;
        }
        return;
      }
      setMarkReadRetryRevision((n) => n + 1);
    });
  }, [scheduleId, executorId]);

  useEffect(() => {
    const visit = markReadVisitRef.current;
    if (visit.scheduleId !== scheduleId) {
      clearMarkReadRetryTimer(visit);
      visit.scheduleId = scheduleId;
      visit.prevExecutorOnline = executorOnline;
      visit.unreadCount = unreadCount;
      visit.connectionGen += 1;
      visit.attemptGen += 1;
      visit.inFlight = null;
      visit.retryAfterInFlight = false;
      visit.latchedUnreadCount = null;
      visit.permanentlyBlocked = false;
      visit.transientRetriesUsed = 0;
    } else {
      const recovered = !visit.prevExecutorOnline && executorOnline;
      visit.prevExecutorOnline = executorOnline;
      if (!executorOnline) {
        clearMarkReadRetryTimer(visit);
      } else if (recovered) {
        clearMarkReadRetryTimer(visit);
        visit.connectionGen += 1;
        visit.attemptGen += 1;
        visit.latchedUnreadCount = null;
        visit.permanentlyBlocked = false;
        visit.transientRetriesUsed = 0;
      }
      if (visit.unreadCount !== unreadCount) {
        clearMarkReadRetryTimer(visit);
        visit.unreadCount = unreadCount;
        visit.attemptGen += 1;
        visit.latchedUnreadCount = null;
        visit.transientRetriesUsed = 0;
      }
    }
    if (!allowMarkRead || !scheduleId || !executorOnline || unreadCount <= 0) return;
    const acknowledgeIfVisible = () => {
      const currentSchedule = scheduleRef.current;
      if (!currentSchedule || currentSchedule.id !== scheduleId) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (visit.permanentlyBlocked) return;
      if (visit.inFlight) {
        if (visit.inFlight.attemptGen !== visit.attemptGen) {
          visit.retryAfterInFlight = true;
        }
        return;
      }
      if (visit.latchedUnreadCount === unreadCount) return;
      clearMarkReadRetryTimer(visit);
      const token = Symbol();
      const targetId = scheduleId;
      const connectionGen = visit.connectionGen;
      const attemptGen = visit.attemptGen;
      const attemptUnreadCount = unreadCount;
      visit.inFlight = { token, attemptGen };
      visit.retryAfterInFlight = false;
      const settle = (outcome: 'fulfilled' | 'transient-error' | 'permanent-error') => {
        if (!visit.mounted || visit.scheduleId !== targetId || visit.inFlight?.token !== token) return;
        const shouldRetry = visit.retryAfterInFlight;
        visit.inFlight = null;
        visit.retryAfterInFlight = false;
        if (outcome === 'permanent-error') {
          if (visit.connectionGen === connectionGen) {
            visit.permanentlyBlocked = true;
            return;
          }
        } else if (visit.attemptGen === attemptGen) {
          visit.latchedUnreadCount = attemptUnreadCount;
          if (
            outcome === 'transient-error' &&
            visit.prevExecutorOnline &&
            visit.transientRetriesUsed < MAX_TRANSIENT_MARK_READ_RETRIES
          ) {
            visit.transientRetriesUsed += 1;
            scheduleMarkReadRetry(visit, targetId, attemptGen, () =>
              setMarkReadRetryRevision((n) => n + 1),
            );
          }
          return;
        }
        if (shouldRetry) {
          setMarkReadRetryRevision((n) => n + 1);
        }
      };
      let pending: Promise<void>;
      try {
        pending = Promise.resolve(onMarkReadRef.current(currentSchedule));
      } catch (error) {
        settle(isPermanentScheduleReadError(error) ? 'permanent-error' : 'transient-error');
        return;
      }
      pending.then(
        () => settle('fulfilled'),
        (error) => settle(isPermanentScheduleReadError(error) ? 'permanent-error' : 'transient-error'),
      );
    };
    acknowledgeIfVisible();
    if (typeof document === 'undefined') return;
    document.addEventListener('visibilitychange', acknowledgeIfVisible);
    return () => {
      document.removeEventListener('visibilitychange', acknowledgeIfVisible);
    };
  }, [allowMarkRead, scheduleId, executorOnline, unreadCount, markReadRetryRevision]);

  const scopedRuns = useMemo(
    () => (scheduleId && runsState.scheduleId === scheduleId ? runsState.items : []),
    [scheduleId, runsState.scheduleId, runsState.items],
  );
  const runsSummary = useMemo(() => summarizeScheduleRuns(scopedRuns), [scopedRuns]);

  if (!schedule && !loading && !scheduleNotFound && onSelectSchedule && (schedules.length > 0 || onCreate)) {
    return (
      <AutomationsOverview
        schedules={schedules}
        runners={runners}
        isMobile={isMobile}
        leadingControl={leadingControl}
        onSelect={onSelectSchedule}
        onCreate={onCreate}
      />
    );
  }

  if (!schedule) {
    return (
      <div className="nara-home-shell">
        {leadingControl && <div className="nara-home-topbar">{leadingControl}</div>}
        <div className="nara-home">
          {loading ? (
            <div className="nara-empty-muted" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Spinner size={14} />
              <span>{t('automations.loading')}</span>
            </div>
          ) : scheduleNotFound ? (
            <div className="nara-route-fallback">
              <AlertCircle size={18} style={{ color: 'var(--nara-amber)' }} />
              <div className="nara-route-fallback-title">{t('automations.unavailableTitle')}</div>
              <div className="nara-route-fallback-desc">{t('automations.unavailableDesc')}</div>
              <button
                type="button"
                className="nara-btn-secondary"
                style={{ height: 32, padding: '0 12px', fontSize: 12.5, marginTop: 4 }}
                onClick={onBackToList}
              >
                {t('automations.backToList')}
              </button>
            </div>
          ) : (
            <div className="nara-route-fallback">
              <Clock size={22} strokeWidth={1.6} style={{ color: 'var(--nara-fg-muted)' }} />
              <div className="nara-route-fallback-title">{t('automations.title')}</div>
              <div className="nara-route-fallback-desc">{t('automations.selectHint')}</div>
            </div>
          )}
        </div>
      </div>
    );
  }

  const runs = scopedRuns;
  const failedRuns = runs.filter((run) => run.status === 'failed' || run.status === 'interrupted');
  const failuresOnly = failuresFor === schedule.id;
  const listedRuns = failuresOnly ? failedRuns : runs;
  const editBlock =
    schedule.source === 'project'
      ? t('automationEditor.blocked.project')
      : schedule.source === 'bot'
        ? t('automationEditor.blocked.buddy')
        : schedule.executionMode === 'script'
          ? t('automationEditor.blocked.script')
          : null;
  const loadingRuns = runsState.scheduleId === schedule.id ? runsState.loading : false;
  const runSummaryParts: string[] = [];
  if (runsSummary.skipped > 0) {
    runSummaryParts.push(
      t('automations.runs.summary.breakdown', {
        executed: runsSummary.executed,
        skipped: runsSummary.skipped,
      }),
    );
  }
  if (runsSummary.totalTokens > 0) {
    const tokenDenominator = runsSummary.executed + runsSummary.skippedWithTokens;
    const formattedTokens = formatCompactTokens(runsSummary.totalTokens);
    runSummaryParts.push(
      runsSummary.tokenRunCount < tokenDenominator
        ? t('automations.runs.summary.partialTokens', {
            count: runsSummary.tokenRunCount,
            total: tokenDenominator,
            tokens: formattedTokens,
          })
        : t('automations.runs.summary.totalTokens', {
            count: runsSummary.tokenRunCount,
            tokens: formattedTokens,
          }),
    );
  }
  const costs = new Map<string, number>();
  for (const { costMoney } of runs) {
    if (costMoney && costMoney.amount > 0) {
      costs.set(costMoney.currency, (costs.get(costMoney.currency) ?? 0) + costMoney.amount);
    }
  }
  for (const [currency, amount] of costs) {
    runSummaryParts.push(formatTurnCostMoney({ currency, amount } as NonNullable<ScheduleRunEntry['costMoney']>));
  }
  const hasRunSummary = runSummaryParts.length > 0 || runsSummary.highRounds;

  const cadence = formatScheduleCadence(schedule, translateFn);
  const nextRel =
    schedule.status === 'active' && !schedule.manual
      ? formatRelativeScheduleTime(schedule.nextFireAt, translateFn)
      : null;
  const nextAbs =
    schedule.status === 'active' && !schedule.manual
      ? formatAbsoluteScheduleTime(schedule.nextFireAt, locale)
      : null;

  const canControl = schedule.executorOnline && busyAction === null;
  const latestRun = latestUnrecoveredFailedRun(runs);
  const latestFailure = latestRun
    ? describeScheduleRunFailure(latestRun, t, locale) ?? latestRun.errorMsg
    : null;
  const latestPrecheckContext = latestRun ? describeScheduleRunPrecheck(latestRun, t) : null;
  const isToggleable = schedule.status !== 'expired';
  const displayedRecent =
    runs.length > 0
      ? runs.slice(0, 12).map((r) => ({ id: r.id, status: r.status, firedAt: r.firedAt }))
      : schedule.recentRuns.slice(0, 12);

  const handleRequestToggle = async () => {
    setActionError(null);
    setActionNotice(null);
    if (schedule.status === 'active') {
      setBusyAction('toggle');
      try {
        const inflight = await api
          .getScheduleInflightCount(schedule.id)
          .catch(() => (schedule.running ? 1 : 0));
        if (inflight > 0) {
          setConfirmPauseInflight(inflight);
          return;
        }
        await onTogglePause(schedule);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(null);
      }
      return;
    }
    setBusyAction('toggle');
    try {
      await onTogglePause(schedule);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmPauseInflight = async () => {
    setBusyAction('toggle');
    setActionError(null);
    try {
      await onTogglePause(schedule);
      setConfirmPauseInflight(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunNow = async () => {
    setBusyAction('run');
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await onRunNow(schedule);
      if (res?.uncertainTimeout) {
        setActionNotice(
          t('automations.action.runStillInProgress', { device: schedule.executorName }),
        );
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmDelete = async () => {
    setBusyAction('delete');
    setActionError(null);
    try {
      await onDelete(schedule);
      setConfirmDelete(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const renderControls = () => (
    <div className="nara-auto-header-controls">
      {isToggleable && (
        <button
          type="button"
          role="switch"
          aria-checked={schedule.status === 'active'}
          aria-label={
            schedule.status === 'active'
              ? t('automations.action.pause')
              : t('automations.action.resume')
          }
          title={
            !schedule.executorOnline
              ? t('automations.action.offlineHint', { device: schedule.executorName })
              : schedule.status === 'active'
                ? t('automations.action.pause')
                : t('automations.action.resume')
          }
          disabled={!canControl}
          className={`nara-auto-switch ${schedule.status === 'active' ? 'is-on' : ''}`}
          onClick={() => void handleRequestToggle()}
        >
          <span className="nara-auto-switch-thumb" />
        </button>
      )}

      <button
        type="button"
        className="nara-icon-btn"
        disabled={!canControl || schedule.running}
        onClick={() => void handleRunNow()}
        title={
          !schedule.executorOnline
            ? t('automations.action.offlineHint', { device: schedule.executorName })
            : t('automations.action.runNow')
        }
        aria-label={t('automations.action.runNow')}
      >
        {busyAction === 'run' ? (
          <Spinner size={14} />
        ) : (
          <Play size={14} />
        )}
      </button>

      {onEdit && (
        <button
          type="button"
          className="nara-icon-btn"
          disabled={!schedule.executorOnline || editBlock !== null}
          onClick={() => onEdit(schedule)}
          title={editBlock ?? t('automationEditor.edit')}
          aria-label={t('automationEditor.edit')}
        >
          <Pencil size={14} />
        </button>
      )}

      {onDuplicate && !isMobile && schedule.executionMode !== 'script' && (
        <button
          type="button"
          className="nara-icon-btn"
          disabled={!schedule.executorOnline}
          onClick={() => onDuplicate(schedule)}
          title={t('automationEditor.duplicate')}
          aria-label={t('automationEditor.duplicate')}
        >
          <Copy size={14} />
        </button>
      )}

      {confirmDelete ? (
        <div className="nara-sched-confirm-group">
          <button
            type="button"
            className="nara-sched-confirm-danger"
            disabled={!canControl}
            onClick={() => void handleConfirmDelete()}
          >
            {busyAction === 'delete' ? (
              <Spinner size={11} />
            ) : (
              t('automations.action.confirmDelete')
            )}
          </button>
          <button
            type="button"
            className="nara-sched-confirm-cancel"
            disabled={busyAction !== null}
            onClick={() => setConfirmDelete(false)}
          >
            {t('automations.action.cancel')}
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="nara-icon-btn nara-sched-icon-btn danger"
          disabled={!canControl}
          onClick={() => setConfirmDelete(true)}
          title={t('automations.action.delete')}
          aria-label={t('automations.action.delete')}
        >
          <Trash2 size={14} />
        </button>
      )}
    </div>
  );

  return (
    <div className="nara-auto-detail-shell">
      {isMobile ? (
        <header className="nara-mobile-topbar">
          <div className="nara-mobile-topbar-left">
            {leadingControl}
            <span className="nara-mobile-topbar-glyph" aria-hidden="true">
              {schedule.running ? (
                <Spinner size={14} style={{ color: 'var(--nara-green)' }} />
              ) : (
                <Clock size={14} style={{ color: 'var(--nara-fg-secondary)' }} />
              )}
            </span>
            <AutomationTitle
              key={schedule.id}
              schedule={schedule}
              className="nara-mobile-topbar-title"
              editable={Boolean(onEdit) && canControl && editBlock === null}
              onError={setActionError}
            />
          </div>
          <div className="nara-mobile-topbar-right">{renderControls()}</div>
        </header>
      ) : (
        <header className="nara-tabbar">
          <div className="nara-tabbar-left">
            {leadingControl && (
              <div className="nara-tabbar-leading">
                {leadingControl}
                <span className="nara-tabbar-sep" aria-hidden="true" />
              </div>
            )}
            <div className="nara-auto-header-title-wrap">
              {schedule.running ? (
                <Spinner size={14} style={{ color: 'var(--nara-green)', flexShrink: 0 }} />
              ) : (
                <Clock size={14} style={{ color: 'var(--nara-fg-muted)', flexShrink: 0 }} />
              )}
              <AutomationTitle
                key={schedule.id}
                schedule={schedule}
                className="nara-auto-header-title"
                editable={Boolean(onEdit) && canControl && editBlock === null}
                onError={setActionError}
              />
              <span
                className={`nara-sched-status-pill ${
                  schedule.running
                    ? 'running'
                    : schedule.unreadFailedCount > 0
                      ? 'failed'
                      : schedule.status
                }`}
              >
                {schedule.running
                  ? t('automations.status.running')
                  : t(`automations.status.${schedule.status}`)}
              </span>
            </div>
          </div>

          <div className="nara-tabbar-meta">
            {schedule.projectName && (
              <span
                className="nara-meta-chip nara-meta-project"
                title={schedule.workingDir ?? undefined}
              >
                <FolderClosed size={12} style={{ flexShrink: 0 }} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {schedule.projectName}
                </span>
              </span>
            )}
            <span
              className="nara-meta-chip bordered nara-meta-device"
              title={t('thread.deviceMeta', { device: schedule.executorName })}
            >
              <span className={`nara-dot ${schedule.executorOnline ? 'online' : ''}`} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {schedule.executorName}
              </span>
            </span>
            {renderControls()}
          </div>
        </header>
      )}

      <div className="nara-auto-detail-scroll">
        <div className="nara-auto-detail-column">
          {confirmPauseInflight !== null && (
            <div className="nara-sched-confirm-bar" role="alert">
              <span>{t('automations.action.confirmPauseInflight', { count: confirmPauseInflight })}</span>
              <div className="nara-sched-confirm-group">
                <button
                  type="button"
                  className="nara-sched-confirm-danger"
                  disabled={!canControl}
                  onClick={() => void handleConfirmPauseInflight()}
                >
                  {t('automations.action.pauseAnyway')}
                </button>
                <button
                  type="button"
                  className="nara-sched-confirm-cancel"
                  disabled={busyAction !== null}
                  onClick={() => setConfirmPauseInflight(null)}
                >
                  {t('automations.action.cancel')}
                </button>
              </div>
            </div>
          )}

          {actionNotice && <div className="nara-sched-pop-notice">{actionNotice}</div>}

          {actionError && (
            <div className="nara-msg-error" role="alert">
              {actionError}
            </div>
          )}

          {latestFailure && (
            <div className="nara-msg-error" role="status" title={latestRun?.errorMsg ?? undefined}>
              {latestPrecheckContext ? (
                <>
                  <div>{latestFailure}</div>
                  <div className="nara-auto-failure-context">{latestPrecheckContext}</div>
                </>
              ) : (
                latestFailure
              )}
            </div>
          )}

          {/* Amp-style visual metadata cards */}
          <section className="nara-auto-summary-grid" aria-label={t('automations.field.schedule')}>
            <div className="nara-auto-metric-card">
              <div className="nara-auto-metric-label">{t('automations.field.schedule')}</div>
              <div className="nara-auto-metric-value">{cadence}</div>
              {schedule.cronExpr && !schedule.manual && schedule.intervalMs == null && (
                <div className="nara-auto-metric-sub mono">{schedule.cronExpr}</div>
              )}
            </div>

            <div className="nara-auto-metric-card">
              <div className="nara-auto-metric-label">{t('automations.field.nextRun')}</div>
              <div className="nara-auto-metric-value">
                {nextRel ??
                  (schedule.status === 'paused'
                    ? t('automations.status.paused')
                    : schedule.manual
                      ? t('automations.cadence.manual')
                      : '—')}
              </div>
              {hold ? (
                <div
                  className="nara-auto-metric-sub nara-auto-hold"
                  title={formatAbsoluteScheduleTime(hold.since, locale) ?? undefined}
                >
                  {t(`automationRuns.${hold.kind}`)}
                  {hold.count > 1 && ` · ${hold.count}`}
                </div>
              ) : (
                nextAbs && <div className="nara-auto-metric-sub">{nextAbs}</div>
              )}
            </div>

            <div className="nara-auto-metric-card">
              <div className="nara-auto-metric-label">{t('automations.field.target')}</div>
              <div className="nara-auto-metric-value">
                {schedule.targetThreadId ? (
                  <button
                    type="button"
                    className="nara-auto-link-btn"
                    onClick={() => onOpenThread(schedule.targetThreadId!)}
                  >
                    <span>{t('automations.target.boundThread')}</span>
                    <ArrowUpRight size={13} />
                  </button>
                ) : (
                  t('automations.target.newThread')
                )}
              </div>
              {schedule.model && (
                <div className="nara-auto-metric-sub mono">{schedule.model}</div>
              )}
            </div>

            <div className="nara-auto-metric-card">
              <div className="nara-auto-metric-label">{t('automations.field.health')}</div>
              {displayedRecent.length > 0 ? (
                <div className="nara-auto-health-bars">
                  {displayedRecent
                    .slice()
                    .reverse()
                    .map((r) => {
                      const rel = formatRelativeScheduleTime(r.firedAt, translateFn);
                      const statusText = t(`automations.runs.status.${r.status}`);
                      return (
                        <span
                          key={r.id}
                          className={`nara-auto-health-bar is-${r.status}`}
                          title={rel ? `${statusText} · ${rel}` : statusText}
                        />
                      );
                    })}
                </div>
              ) : (
                <div className="nara-auto-metric-sub">{t('automations.runs.empty')}</div>
              )}
            </div>
          </section>

          {/* Saved Prompt */}
          {schedule.prompt.trim() && (
            <section className="nara-auto-section">
              <div className="nara-auto-section-head">
                <span className="nara-auto-section-title">{t('automations.field.prompt')}</span>
                <div className="nara-auto-tags">
                  {schedule.executionMode === 'script' && (
                    <span className="nara-sched-tag">{t('automations.meta.script')}</span>
                  )}
                  {schedule.hasWebhook && (
                    <span className="nara-sched-tag">{t('automations.meta.webhook')}</span>
                  )}
                  {schedule.hasPreRunHook && (
                    <span className="nara-sched-tag">{t('automations.meta.precheck')}</span>
                  )}
                  {schedule.silentWhenIdle && (
                    <span className="nara-sched-tag">{t('automations.meta.silent')}</span>
                  )}
                </div>
              </div>
              <div className="nara-auto-prompt-card">
                <MarkdownProse text={schedule.prompt.trim()} />
              </div>
            </section>
          )}

          {/* Run History Timeline */}
          <section className="nara-auto-section">
            <div className="nara-auto-section-head nara-auto-runs-head">
              <span className="nara-auto-section-title-group">
                <span className="nara-auto-section-title">{t('automations.field.runs')}</span>
                {loadingRuns && (
                  <Spinner size={12} style={{ color: 'var(--nara-fg-muted)' }} />
                )}
                {(failedRuns.length > 0 || failuresOnly) && (
                  <button
                    type="button"
                    className={`nara-auto-failures${failuresOnly ? ' is-on' : ''}`}
                    aria-pressed={failuresOnly}
                    aria-label={t('automationRuns.failedOnly')}
                    title={t('automationRuns.failedOnly')}
                    onClick={() => setFailuresFor(failuresOnly ? null : schedule.id)}
                  >
                    <AlertCircle size={12} aria-hidden="true" />
                    {failedRuns.length}
                  </button>
                )}
              </span>
              {hasRunSummary && (
                <div className="nara-auto-runs-summary">
                  {runSummaryParts.length > 0 && <span>{runSummaryParts.join(' · ')}</span>}
                  {runsSummary.highRounds && (
                    <span className="nara-auto-runs-high-rounds">
                      {t('automations.runs.summary.highRounds', { count: runsSummary.executed })}
                    </span>
                  )}
                </div>
              )}
            </div>

            {listedRuns.length === 0 ? (
              <div className="nara-auto-runs-empty">
                {failuresOnly ? t('automationRuns.noFailures') : loadingRuns ? t('automations.runs.loading') : t('automations.runs.empty')}
              </div>
            ) : (
              <div className="nara-auto-runs-list" role="list">
                {listedRuns.map((run) => {
                  const rel = formatRelativeScheduleTime(run.firedAt, translateFn);
                  const abs = formatAbsoluteScheduleTime(run.firedAt, locale);
                  const duration =
                    run.status !== 'skipped'
                      ? formatScheduleRunDuration(run.firedAt, run.finishedAt, undefined, locale)
                      : null;
                  const statusLabel = t(`automations.runs.status.${run.status}`);
                  const failureReason = describeScheduleRunFailure(run, t, locale);
                  const precheckContext = describeScheduleRunPrecheck(run, t);
                  const skipGuidance = !failureReason && !run.errorMsg ? describeScheduleRunSkip(run, t) : null;
                  const preview = failureReason ?? run.errorMsg ?? skipGuidance?.summary ?? run.resultText;
                  const previewHint = skipGuidance?.hint ?? null;
                  const previewDetail = failureReason ? run.errorMsg : skipGuidance?.detail ?? null;
                  const isErrorPreview = Boolean(failureReason || run.errorMsg);
                  const targetThreadId = run.threadId ?? schedule.targetThreadId;

                  return (
                    <div
                      key={run.id}
                      role="listitem"
                      className={`nara-auto-run-row is-${run.status} ${targetThreadId ? 'is-clickable' : ''}`}
                    >
                      <div className="nara-auto-run-icon" title={statusLabel}>
                        {run.status === 'running' ? (
                          <Spinner size={14} />
                        ) : run.status === 'success' ? (
                          <CheckCircle2 size={14} />
                        ) : run.status === 'failed' || run.status === 'interrupted' ? (
                          <AlertCircle size={14} />
                        ) : (
                          <SkipForward size={14} />
                        )}
                      </div>

                      <div className="nara-auto-run-main">
                        <div className="nara-auto-run-top">
                          <span className="nara-auto-run-status">{statusLabel}</span>
                          {run.triggerSource === 'webhook' && (
                            <span className="nara-sched-tag">{t('automations.runs.trigger.webhook')}</span>
                          )}
                          {(run.triggerSource === 'pr-status' || run.triggerSource === 'pr-check') && (
                            <span className="nara-sched-tag">{t('automations.runs.trigger.pr')}</span>
                          )}
                          {duration && <span className="nara-auto-run-dur mono">{duration}</span>}
                          {run.costMoney && run.costMoney.amount > 0 && (
                            <span className="nara-auto-run-dur mono">{formatTurnCostMoney(run.costMoney)}</span>
                          )}
                          <span className="nara-auto-run-time" title={abs ?? undefined}>
                            {rel ?? abs ?? '—'}
                          </span>
                        </div>
                        {preview && (previewHint || previewDetail) ? (
                          <details className="nara-auto-run-failure">
                            <summary
                              className={
                                precheckContext
                                  ? 'nara-auto-run-failure-summary'
                                  : `nara-auto-run-preview ${isErrorPreview ? 'is-error' : ''}`
                              }
                            >
                              {precheckContext ? (
                                <>
                                  <span className={`nara-auto-run-preview ${isErrorPreview ? 'is-error' : ''}`}>
                                    <ChevronRight
                                      size={12}
                                      className="nara-auto-run-failure-chevron"
                                      aria-hidden="true"
                                    />
                                    {preview}
                                  </span>
                                  <span className="nara-auto-run-precheck">{precheckContext}</span>
                                </>
                              ) : (
                                <>
                                  <ChevronRight
                                    size={12}
                                    className="nara-auto-run-failure-chevron"
                                    aria-hidden="true"
                                  />
                                  {preview}
                                </>
                              )}
                            </summary>
                            {previewHint && <div className="nara-auto-run-skip-hint">{previewHint}</div>}
                            {previewDetail && <div className="nara-auto-run-failure-detail mono">{previewDetail}</div>}
                          </details>
                        ) : (
                          preview && (
                            <>
                              <div className={`nara-auto-run-preview ${isErrorPreview ? 'is-error' : ''}`}>
                                {preview}
                              </div>
                              {precheckContext && (
                                <div className="nara-auto-run-precheck">{precheckContext}</div>
                              )}
                            </>
                          )
                        )}
                      </div>

                      {onEdit && run.status !== 'running' && (
                        <button
                          type="button"
                          className="nara-icon-btn nara-auto-run-delete"
                          disabled={!schedule.executorOnline}
                          onClick={() => setRunToDelete(run)}
                          title={t('automationRuns.delete')}
                          aria-label={t('automationRuns.delete')}
                        >
                          <Trash2 size={13} />
                        </button>
                      )}

                      {targetThreadId && (
                        <button
                          type="button"
                          className="nara-icon-btn nara-auto-run-open"
                          onClick={() => onOpenThread(targetThreadId)}
                          title={t('automations.runs.openSession')}
                          aria-label={t('automations.runs.openSession')}
                        >
                          <ArrowUpRight size={14} />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
          {isMobile && onDuplicate && schedule.executionMode !== 'script' && (
            <button
              type="button"
              className="nara-btn-secondary nara-auto-duplicate"
              disabled={!schedule.executorOnline}
              onClick={() => onDuplicate(schedule)}
            >
              <Copy size={14} aria-hidden="true" />
              {t('automationEditor.duplicate')}
            </button>
          )}
        </div>
      </div>
      {runToDelete && (
        <DeleteRunDialog
          executorId={schedule.executorId}
          runId={runToDelete.id}
          summary={[
            t(`automations.runs.status.${runToDelete.status}`),
            formatAbsoluteScheduleTime(runToDelete.firedAt, locale),
          ]
            .filter(Boolean)
            .join(' · ')}
          onClose={() => setRunToDelete(null)}
          onDeleted={(runId) => {
            setRunToDelete(null);
            setRunsState((current) => ({ ...current, items: current.items.filter((item) => item.id !== runId) }));
          }}
        />
      )}
    </div>
  );
}
