import { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Clock,
  Loader2,
  Play,
  Trash2,
} from 'lucide-react';
import { api } from '../api';
import type { RunScheduleNowResult, ScheduleRecentRun, UnifiedSchedule } from '../types';
import { formatAutomationDisplayName, useI18n } from '../i18n';
import {
  formatAbsoluteScheduleTime,
  formatRelativeScheduleTime,
  formatScheduleCadence,
} from '../schedules';
import { isImeComposing } from './ComposerPickers';

export interface ThreadSchedulePopoverProps {
  schedules: readonly UnifiedSchedule[];
  compact?: boolean;
  onTogglePause: (schedule: UnifiedSchedule) => Promise<void>;
  onRunNow: (schedule: UnifiedSchedule) => Promise<RunScheduleNowResult>;
  onDelete: (schedule: UnifiedSchedule) => Promise<void>;
  onOpenAutomation: (schedule: UnifiedSchedule) => void;
  onScheduleHydrated?: (schedule: UnifiedSchedule) => void;
}

export function ThreadSchedulePopover({
  schedules,
  compact = false,
  onTogglePause,
  onRunNow,
  onDelete,
  onOpenAutomation,
  onScheduleHydrated,
}: ThreadSchedulePopoverProps) {
  const { t, tp, locale } = useI18n();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [busyAction, setBusyAction] = useState<'toggle' | 'run' | 'delete' | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmPauseInflight, setConfirmPauseInflight] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [recentHistory, setRecentHistory] = useState<ScheduleRecentRun[] | null>(null);

  const safeIndex = selectedIndex < schedules.length ? selectedIndex : 0;
  const activeSchedule = schedules[safeIndex] ?? schedules[0] ?? null;

  useEffect(() => {
    setConfirmDelete(false);
    setConfirmPauseInflight(null);
    setActionError(null);
    setActionNotice(null);
    setRecentHistory(null);
  }, [activeSchedule?.id, open]);

  // Hydrate full prompt & hook metadata on demand when the popover opens on a summary row.
  useEffect(() => {
    if (!open || !activeSchedule || !activeSchedule.summaryOnly || !activeSchedule.executorOnline) {
      return;
    }
    let cancelled = false;
    void api
      .getSchedule(activeSchedule.id)
      .then((full) => {
        if (!cancelled && full) onScheduleHydrated?.(full);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, activeSchedule, onScheduleHydrated]);

  // Load bounded recent execution history from `maker:schedule:list-runs` so health dots
  // reflect true recent runs rather than the sparse sidebar binding index.
  useEffect(() => {
    if (!open || !activeSchedule || !activeSchedule.executorOnline) return;
    let cancelled = false;
    void api
      .listScheduleRuns(activeSchedule.id, 8)
      .then((runs) => {
        if (cancelled) return;
        setRecentHistory(
          runs.slice(0, 8).map((r) => ({
            id: r.id,
            status: r.status,
            firedAt: r.firedAt,
            finishedAt: r.finishedAt,
            sessionId: r.sessionId,
            threadId: r.threadId,
            readAt: r.readAt,
          })),
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [
    open,
    activeSchedule?.id,
    activeSchedule?.executorOnline,
    activeSchedule?.lastFiredAt,
    activeSchedule?.latestRunStatus,
    activeSchedule?.running,
  ]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImeComposing(e)) {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  if (!activeSchedule) return null;

  const anyRunning = schedules.some((s) => s.running);
  const anyFailed = schedules.some((s) => s.unreadFailedCount > 0);
  const allPaused = schedules.every((s) => s.status !== 'active');

  const translateFn = t as (k: string, p?: Record<string, string | number>) => string;
  const primaryCadence = formatScheduleCadence(activeSchedule, translateFn);
  const triggerLabel = anyRunning
    ? t('automations.thread.running')
    : schedules.length > 1
      ? tp(schedules.length, 'automations.thread.indicatorCountOne', 'automations.thread.indicatorCount')
      : allPaused
        ? t('automations.thread.paused')
        : primaryCadence;
  const displayScheduleName = formatAutomationDisplayName(activeSchedule.name, t);
  const triggerTitle =
    schedules.length > 1
      ? tp(schedules.length, 'automations.thread.indicatorCountOne', 'automations.thread.indicatorCount')
      : t('automations.thread.indicator', { name: displayScheduleName });

  const nextRel =
    activeSchedule.status === 'active' && !activeSchedule.manual
      ? formatRelativeScheduleTime(activeSchedule.nextFireAt, translateFn)
      : null;
  const nextAbs =
    activeSchedule.status === 'active' && !activeSchedule.manual
      ? formatAbsoluteScheduleTime(activeSchedule.nextFireAt, locale)
      : null;

  const canControl = activeSchedule.executorOnline && busyAction === null;
  const isToggleable = activeSchedule.status !== 'expired';

  const handleRequestToggle = async () => {
    setActionError(null);
    setActionNotice(null);
    if (activeSchedule.status === 'active') {
      setBusyAction('toggle');
      try {
        const inflight = await api
          .getScheduleInflightCount(activeSchedule.id)
          .catch(() => (activeSchedule.running ? 1 : 0));
        if (inflight > 0) {
          setConfirmPauseInflight(inflight);
          return;
        }
        await onTogglePause(activeSchedule);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(null);
      }
      return;
    }
    setBusyAction('toggle');
    try {
      await onTogglePause(activeSchedule);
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
      await onTogglePause(activeSchedule);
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
      const res = await onRunNow(activeSchedule);
      if (res?.uncertainTimeout) {
        setActionNotice(
          t('automations.action.runStillInProgress', { device: activeSchedule.executorName }),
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
      await onDelete(activeSchedule);
      setConfirmDelete(false);
      if (schedules.length <= 1) setOpen(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="nara-sched-pop-wrap" ref={wrapRef}>
      <button
        type="button"
        className={[
          compact ? 'nara-icon-btn nara-mobile-icon-btn nara-sched-trigger-icon' : 'nara-meta-chip bordered nara-sched-trigger',
          anyRunning ? 'is-running' : '',
          anyFailed ? 'is-failed' : '',
          allPaused ? 'is-paused' : '',
          open ? 'is-open' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        onClick={() => setOpen((v) => !v)}
        title={triggerTitle}
        aria-label={triggerTitle}
        aria-expanded={open}
        aria-haspopup="dialog"
      >
        {anyRunning ? (
          <span className="nara-spin" aria-hidden="true">
            <Loader2 size={compact ? 15 : 12} />
          </span>
        ) : (
          <Clock size={compact ? 15 : 12} strokeWidth={1.85} />
        )}
        {!compact && <span className="nara-sched-trigger-label">{triggerLabel}</span>}
        {anyFailed && <span className="nara-sched-alert-dot" aria-hidden="true" />}
      </button>

      {open && (
        <div
          className="nara-sched-popover"
          role="dialog"
          aria-label={t('automations.title')}
        >
          {schedules.length > 1 && (
            <div className="nara-sched-pop-tabs" role="tablist">
              {schedules.map((item, idx) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={idx === safeIndex}
                  className={`nara-sched-pop-tab ${idx === safeIndex ? 'active' : ''}`}
                  onClick={() => setSelectedIndex(idx)}
                  title={formatAutomationDisplayName(item.name, t)}
                >
                  <span
                    className={`nara-sched-status-dot ${
                      item.running ? 'running' : item.unreadFailedCount > 0 ? 'failed' : item.status
                    }`}
                  />
                  <span className="nara-sched-pop-tab-name">{formatAutomationDisplayName(item.name, t)}</span>
                </button>
              ))}
            </div>
          )}

          <div className="nara-sched-pop-head">
            <div className="nara-sched-pop-title-block">
              <div className="nara-sched-pop-name" title={displayScheduleName}>
                {displayScheduleName}
              </div>
              <div className="nara-sched-pop-sub">
                <span
                  className={`nara-sched-status-pill ${
                    activeSchedule.running
                      ? 'running'
                      : activeSchedule.unreadFailedCount > 0
                        ? 'failed'
                        : activeSchedule.status
                  }`}
                >
                  {activeSchedule.running
                    ? t('automations.status.running')
                    : t(`automations.status.${activeSchedule.status}`)}
                </span>
                {activeSchedule.hasWebhook && (
                  <span className="nara-sched-tag">{t('automations.meta.webhook')}</span>
                )}
                {activeSchedule.silentWhenIdle && (
                  <span className="nara-sched-tag">{t('automations.meta.silent')}</span>
                )}
              </div>
            </div>

            {isToggleable && (
              <button
                type="button"
                role="switch"
                aria-checked={activeSchedule.status === 'active'}
                aria-label={
                  activeSchedule.status === 'active'
                    ? t('automations.action.pause')
                    : t('automations.action.resume')
                }
                title={
                  !activeSchedule.executorOnline
                    ? t('automations.action.offlineHint', { device: activeSchedule.executorName })
                    : activeSchedule.status === 'active'
                      ? t('automations.action.pause')
                      : t('automations.action.resume')
                }
                disabled={!canControl}
                className={`nara-auto-switch ${activeSchedule.status === 'active' ? 'is-on' : ''}`}
                onClick={() => void handleRequestToggle()}
              >
                <span className="nara-auto-switch-thumb" />
              </button>
            )}
          </div>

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

          <div className="nara-sched-pop-meta">
            <div className="nara-sched-pop-kv">
              <span className="nara-sched-pop-k">{t('automations.field.schedule')}</span>
              <span
                className="nara-sched-pop-v"
                title={activeSchedule.cronExpr || undefined}
              >
                {primaryCadence}
              </span>
            </div>
            <div className="nara-sched-pop-kv">
              <span className="nara-sched-pop-k">{t('automations.field.nextRun')}</span>
              <span className="nara-sched-pop-v" title={nextAbs ?? undefined}>
                {nextRel
                  ? nextAbs
                    ? `${nextRel} · ${nextAbs}`
                    : nextRel
                  : activeSchedule.status === 'paused'
                    ? t('automations.status.paused')
                    : activeSchedule.manual
                      ? t('automations.cadence.manual')
                      : '—'}
              </span>
            </div>
          </div>

          {(recentHistory ?? activeSchedule.recentRuns).length > 0 && (
            <div className="nara-sched-health-row" aria-label={t('automations.field.health')}>
              <span className="nara-sched-pop-k">{t('automations.field.health')}</span>
              <div className="nara-sched-run-dots">
                {(recentHistory ?? activeSchedule.recentRuns)
                  .slice(0, 8)
                  .reverse()
                  .map((run) => {
                    const rel = formatRelativeScheduleTime(run.firedAt, translateFn);
                    const statusLabel = t(`automations.runs.status.${run.status}`);
                    return (
                      <span
                        key={run.id}
                        className={`nara-sched-run-dot is-${run.status}`}
                        title={rel ? `${statusLabel} · ${rel}` : statusLabel}
                      />
                    );
                  })}
              </div>
            </div>
          )}

          {activeSchedule.prompt.trim() && (
            <div className="nara-sched-pop-prompt">
              <div className="nara-sched-pop-prompt-text">{activeSchedule.prompt.trim()}</div>
            </div>
          )}

          {actionNotice && <div className="nara-sched-pop-notice">{actionNotice}</div>}
          {actionError && <div className="nara-sched-pop-error">{actionError}</div>}

          <div className="nara-sched-pop-actions">
            <button
              type="button"
              className="nara-sched-action-btn"
              disabled={!canControl || activeSchedule.running}
              onClick={() => void handleRunNow()}
              title={
                !activeSchedule.executorOnline
                  ? t('automations.action.offlineHint', { device: activeSchedule.executorName })
                  : t('automations.action.runNow')
              }
            >
              {busyAction === 'run' ? (
                <span className="nara-spin" aria-hidden="true">
                  <Loader2 size={12} />
                </span>
              ) : (
                <Play size={12} />
              )}
              <span>{t('automations.action.runNow')}</span>
            </button>

            <div className="nara-sched-pop-actions-right">
              <button
                type="button"
                className="nara-icon-btn nara-sched-icon-btn"
                onClick={() => {
                  setOpen(false);
                  onOpenAutomation(activeSchedule);
                }}
                title={t('automations.action.openDetail')}
                aria-label={t('automations.action.openDetail')}
              >
                <ArrowUpRight size={14} />
              </button>

              {confirmDelete ? (
                <div className="nara-sched-confirm-group">
                  <button
                    type="button"
                    className="nara-sched-confirm-danger"
                    disabled={!canControl}
                    onClick={() => void handleConfirmDelete()}
                  >
                    {busyAction === 'delete' ? (
                      <span className="nara-spin" aria-hidden="true">
                        <Loader2 size={11} />
                      </span>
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
                  <Trash2 size={13} />
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
