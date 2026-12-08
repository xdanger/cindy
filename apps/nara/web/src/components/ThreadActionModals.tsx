import { Fragment, useEffect, useRef, useState, type RefObject } from 'react';
import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  Link2,
  Loader2,
  Pencil,
  Plus,
  Trash2,
  UserMinus,
  Users,
  X,
} from 'lucide-react';
import { extractForkErrorCode } from '@cindy/maker-shared/fork-request';
import {
  TASK_TAG_COLORS,
  taskTagEditRevision,
  taskTagErrorKey,
  type TaskTag,
  type TaskTagColor,
} from '@cindy/maker-shared';
import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import {
  parseTaskSnoozeTime,
  taskSnoozeOptions,
  toLocalDateTimeValue,
} from '@cindy/maker-shared/task-snooze-options';
import {
  isRemoteSessionDeletionUnknown,
  type SharedTaskDetail,
  type SharedTaskHostState,
} from '@cindy/device-link';
import { api } from '../api';
import {
  formatAutomationDisplayName,
  formatThreadDisplayTitle,
  useI18n,
  type MessageKey,
} from '../i18n';
import {
  canDiscardWorktreePreflight,
  copyTextToClipboard,
  isDirtyWorktreePreflight,
  isUnmergedWorktreePreflight,
  resolveTagDisplayName,
} from '../threadContextMenuModel';
import type { ArchiveBoundSchedule } from '../archiveBoundSchedules';
import type { UnifiedThread, WorktreeRemovalPreflight } from '../types';
import { isImeComposing } from './ComposerPickers';

// Native players count: with `controls` they take keyboard focus, and Tab has to be able to reach them.
const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), video[controls], audio[controls], [tabindex]:not([tabindex="-1"])';

/**
 * Accessible modal focus scope: sets initial focus inside the dialog, traps Tab /
 * Shift+Tab within the panel, handles Escape (respecting IME), and restores focus
 * to the previously focused element when closed.
 */
export function useModalFocusScope(
  modalRef: RefObject<HTMLDivElement | null>,
  onEscape: () => void,
  initialFocusRef?: RefObject<HTMLElement | null>,
) {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  useEffect(() => {
    const prevFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusInitial = () => {
      if (initialFocusRef?.current && !initialFocusRef.current.hasAttribute('disabled')) {
        initialFocusRef.current.focus();
        return;
      }
      const first = modalRef.current?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      if (first) {
        first.focus();
      } else {
        modalRef.current?.focus();
      }
    };
    focusInitial();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImeComposing(e)) {
        e.preventDefault();
        e.stopPropagation();
        onEscapeRef.current();
        return;
      }
      if (e.key === 'Tab' && modalRef.current) {
        const focusables = [
          ...modalRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ].filter((el) => el.offsetParent !== null || el === document.activeElement);
        if (focusables.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        if (e.shiftKey) {
          if (!active || !modalRef.current.contains(active) || active === first) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || !modalRef.current.contains(active) || active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (prevFocus && prevFocus.isConnected && prevFocus.offsetParent !== null) {
        prevFocus.focus();
      }
    };
  }, [modalRef, initialFocusRef]);
}

function tagSwatchColor(color: TaskTagColor): string {
  const resolved = color === 'none' || color === 'white' ? 'white' : color;
  return `var(--nara-tag-${resolved})`;
}

const TAG_ERROR_MAP: Record<string, MessageKey> = {
  unavailable: 'tags.err.unavailable',
  offline: 'tags.err.offline',
  conflict: 'tags.err.conflict',
  favoritesFull: 'tags.err.favoritesFull',
  alreadyExists: 'tags.err.alreadyExists',
  remoteBusy: 'tags.err.remoteBusy',
  loadFailed: 'tags.err.loadFailed',
  failed: 'tags.err.failed',
};

function mapTagError(error: unknown, action: Parameters<typeof taskTagErrorKey>[1]): MessageKey {
  const key = taskTagErrorKey(error, action);
  return TAG_ERROR_MAP[key] ?? 'tags.err.failed';
}

/* ─── Delete Confirmation Modal ────────────────────────────────────────── */

export function ThreadDeleteConfirmModal({
  thread,
  preflight,
  onClose,
  onConfirm,
}: {
  thread: UnifiedThread;
  preflight: WorktreeRemovalPreflight;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  useModalFocusScope(
    modalRef,
    () => {
      if (!busy) onClose();
    },
    cancelBtnRef,
  );

  const dirty = isDirtyWorktreePreflight(preflight);
  const unmerged = isUnmergedWorktreePreflight(preflight);

  const handleConfirm = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (err) {
      const msg = isRemoteSessionDeletionUnknown(err)
        ? t('threadMenu.toast.deleteUnconfirmed')
        : err instanceof Error
          ? err.message
          : t('threadMenu.toast.deleteFailed');
      setError(msg);
      setBusy(false);
    }
  };

  return (
    <div
      className="nara-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="nara-delete-thread-title"
    >
      <div className="nara-action-modal" ref={modalRef} tabIndex={-1}>
        <div className="nara-action-modal-head">
          <h3 id="nara-delete-thread-title" className="nara-action-modal-title">
            {t('threadMenu.deleteModal.title')}
          </h3>
          <button
            type="button"
            className="nara-icon-btn"
            disabled={busy}
            onClick={onClose}
            aria-label={t('newThread.close')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="nara-action-modal-body">
          <p className="nara-action-modal-desc">
            {t('threadMenu.deleteModal.body', { title: formatThreadDisplayTitle(thread.title, t) })}
          </p>
          {dirty && (
            <div className="nara-action-modal-warn" role="alert">
              <AlertTriangle size={14} className="nara-action-modal-warn-icon" />
              <span>
                {unmerged
                  ? t('threadMenu.worktree.unmergedWarning')
                  : t('threadMenu.worktree.dirtyWarning')}
              </span>
            </div>
          )}
          {error && <div className="nara-action-modal-err">{error}</div>}
        </div>

        <div className="nara-action-modal-footer">
          <button
            ref={cancelBtnRef}
            type="button"
            className="nara-btn-ghost"
            disabled={busy}
            onClick={onClose}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="nara-btn-danger"
            disabled={busy}
            onClick={() => void handleConfirm()}
          >
            {busy && (
              <span className="nara-spin" aria-hidden="true">
                <Loader2 size={13} />
              </span>
            )}
            <span>{t('threadMenu.delete')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export interface ThreadArchiveConfirmOptions {
  discardWorktreeChanges?: true;
  deleteSchedules?: readonly ArchiveBoundSchedule[];
}

export function ThreadArchiveConfirmModal({
  thread,
  preflight,
  schedules = [],
  onClose,
  onConfirm,
}: {
  thread: UnifiedThread;
  preflight: WorktreeRemovalPreflight;
  schedules?: readonly ArchiveBoundSchedule[];
  onClose: () => void;
  onConfirm: (opts?: ThreadArchiveConfirmOptions) => Promise<void>;
}) {
  const { t, tp } = useI18n();
  const [busyMode, setBusyMode] = useState<'keep' | 'discard' | null>(null);
  const [deleteSchedulesChecked, setDeleteSchedulesChecked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  useModalFocusScope(
    modalRef,
    () => {
      if (!busyMode) onClose();
    },
    cancelBtnRef,
  );

  const unmerged = isUnmergedWorktreePreflight(preflight);
  const canDiscard = canDiscardWorktreePreflight(preflight);
  const unknown = preflight === 'unknown';
  const worktreeAtRisk = preflight !== 'clean';
  const deletableSchedules = schedules.filter((schedule) => schedule.deletable);
  const keptSchedules = schedules.filter((schedule) => !schedule.deletable);
  const deleting = deleteSchedulesChecked && deletableSchedules.length > 0;
  const scheduleNames = (items: readonly ArchiveBoundSchedule[]) =>
    items
      .map((schedule) =>
        t('threadMenu.archiveModal.scheduleName', {
          name: formatAutomationDisplayName(schedule.name, t),
        }),
      )
      .join(t('threadMenu.archiveModal.scheduleNameSeparator'));
  const keepNotice = (items: readonly ArchiveBoundSchedule[]) => {
    const restoring = items.filter((schedule) => schedule.restoresThread);
    const elsewhere = items.filter((schedule) => !schedule.restoresThread);
    const parts = [
      restoring.length > 0
        ? tp(restoring.length, 'threadMenu.archiveModal.scheduleKeepOne', 'threadMenu.archiveModal.scheduleKeep', {
            names: scheduleNames(restoring),
          })
        : null,
      elsewhere.length > 0
        ? tp(elsewhere.length, 'threadMenu.archiveModal.scheduleKeptOne', 'threadMenu.archiveModal.scheduleKept', {
            names: scheduleNames(elsewhere),
          })
        : null,
    ];
    return parts.filter((part): part is string => part !== null);
  };
  const deleteNotice = deleting
    ? tp(
        deletableSchedules.length,
        'threadMenu.archiveModal.scheduleDeleteOne',
        'threadMenu.archiveModal.scheduleDelete',
        { names: scheduleNames(deletableSchedules) },
      )
    : null;
  const scheduleKeepNotice = keepNotice(deleting ? keptSchedules : schedules);

  const submit = async (mode: 'keep' | 'discard') => {
    if (busyMode) return;
    setBusyMode(mode);
    setError(null);
    try {
      await onConfirm({
        ...(mode === 'discard' ? { discardWorktreeChanges: true as const } : {}),
        ...(deleting ? { deleteSchedules: deletableSchedules } : {}),
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('threadMenu.toast.archiveFailed'));
      setBusyMode(null);
    }
  };

  return (
    <div
      className="nara-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="nara-archive-thread-title"
    >
      <div className="nara-action-modal" ref={modalRef} tabIndex={-1}>
        <div className="nara-action-modal-head">
          <h3 id="nara-archive-thread-title" className="nara-action-modal-title">
            {t('threadMenu.archiveModal.title')}
          </h3>
          <button
            type="button"
            className="nara-icon-btn"
            disabled={busyMode !== null}
            onClick={onClose}
            aria-label={t('newThread.close')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="nara-action-modal-body">
          <p className="nara-action-modal-desc">
            {t('threadMenu.archiveModal.body', { title: formatThreadDisplayTitle(thread.title, t) })}
          </p>
          {worktreeAtRisk && (
            <div className="nara-action-modal-warn" role="alert">
              <AlertTriangle size={14} className="nara-action-modal-warn-icon" />
              <span>
                {unknown
                  ? t('threadMenu.worktree.unknownWarning')
                  : unmerged
                    ? t('threadMenu.worktree.unmergedWarning')
                    : t('threadMenu.worktree.dirtyWarning')}
              </span>
            </div>
          )}
          {scheduleKeepNotice.length > 0 && (
            <div className="nara-action-modal-note">
              <Clock size={14} className="nara-action-modal-note-icon" />
              <span>
                {scheduleKeepNotice.map((part, index) => (
                  <Fragment key={index}>
                    {index > 0 && <br />}
                    {part}
                  </Fragment>
                ))}
              </span>
            </div>
          )}
          {deleteNotice && (
            <div className="nara-action-modal-warn" role="alert">
              <Trash2 size={14} className="nara-action-modal-warn-icon" />
              <span>{deleteNotice}</span>
            </div>
          )}
          {deletableSchedules.length > 0 && (
            <label className="nara-action-modal-check">
              <input
                type="checkbox"
                checked={deleteSchedulesChecked}
                disabled={busyMode !== null}
                onChange={(e) => setDeleteSchedulesChecked(e.target.checked)}
              />
              <span
                className={`nara-checkbox-box ${deleteSchedulesChecked ? 'checked' : ''}`}
                aria-hidden="true"
              >
                {deleteSchedulesChecked && <Check size={12} strokeWidth={2.75} />}
              </span>
              <span>
                {tp(
                  deletableSchedules.length,
                  'threadMenu.archiveModal.deleteSchedulesOne',
                  'threadMenu.archiveModal.deleteSchedules',
                )}
              </span>
            </label>
          )}
          {error && <div className="nara-action-modal-err">{error}</div>}
        </div>

        <div className="nara-action-modal-footer is-wrapping">
          <button
            ref={cancelBtnRef}
            type="button"
            className="nara-btn-ghost"
            disabled={busyMode !== null}
            onClick={onClose}
          >
            {t('common.cancel')}
          </button>
          {canDiscard && (
            <button
              type="button"
              className="nara-btn-danger"
              disabled={busyMode !== null}
              onClick={() => void submit('discard')}
            >
              {busyMode === 'discard' && (
                <span className="nara-spin" aria-hidden="true">
                  <Loader2 size={13} />
                </span>
              )}
              <span className="nara-action-modal-swap">
                <span data-hidden={deleting}>{t('threadMenu.archiveModal.discardAndArchive')}</span>
                {deletableSchedules.length > 0 && (
                  <span data-hidden={!deleting}>
                    {t('threadMenu.archiveModal.discardDeleteAndArchive')}
                  </span>
                )}
              </span>
            </button>
          )}
          <button
            type="button"
            className={deleting ? 'nara-btn-danger' : 'nara-btn-primary'}
            disabled={busyMode !== null}
            onClick={() => void submit('keep')}
          >
            {busyMode === 'keep' && (
              <span className="nara-spin" aria-hidden="true">
                <Loader2 size={13} />
              </span>
            )}
            <span className="nara-action-modal-swap">
              <span data-hidden={deleting}>{t('threadMenu.archive')}</span>
              {deletableSchedules.length > 0 && (
                <span data-hidden={!deleting}>{t('threadMenu.archiveModal.deleteAndArchive')}</span>
              )}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}

/* ─── Custom Snooze Modal ──────────────────────────────────────────────── */

export function ThreadCustomSnoozeModal({
  thread,
  onClose,
  onConfirm,
}: {
  thread: UnifiedThread;
  onClose: () => void;
  onConfirm: (untilIso: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(() => {
    const existing = taskSnoozeUntil({
      snoozedUntil: thread.snoozedUntil,
      snoozedAt: thread.snoozedAt,
      userSendAt: thread.userSendAt,
    });
    const initial =
      Number.isFinite(existing) && existing > Date.now()
        ? new Date(existing)
        : taskSnoozeOptions(new Date()).find((o) => o.id === 'tomorrow')!.until;
    return toLocalDateTimeValue(initial);
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useModalFocusScope(
    modalRef,
    () => {
      if (!busy) onClose();
    },
    inputRef,
  );

  const parsed = parseTaskSnoozeTime(value, Date.now());
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  const submit = async () => {
    const target = parseTaskSnoozeTime(value, Date.now());
    if (!target) {
      setError(t('threadMenu.snooze.invalidTime'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onConfirm(target.toISOString());
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('threadMenu.toast.snoozeFailed'));
      setBusy(false);
    }
  };

  return (
    <div
      className="nara-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="nara-custom-snooze-title"
    >
      <div className="nara-action-modal" ref={modalRef} tabIndex={-1}>
        <div className="nara-action-modal-head">
          <h3 id="nara-custom-snooze-title" className="nara-action-modal-title">
            <Clock size={15} />
            <span>{t('threadMenu.snooze.title')}</span>
          </h3>
          <button
            type="button"
            className="nara-icon-btn"
            disabled={busy}
            onClick={onClose}
            aria-label={t('newThread.close')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="nara-action-modal-body">
          <label className="nara-action-field">
            <span className="nara-action-field-label">{t('threadMenu.snooze.wakeAt')}</span>
            <input
              ref={inputRef}
              type="datetime-local"
              className="nara-action-input"
              value={value}
              min={toLocalDateTimeValue(new Date(Date.now() + 60_000))}
              max={toLocalDateTimeValue(new Date(Date.now() + 366 * 86_400_000))}
              onChange={(e) => {
                setValue(e.target.value);
                setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !isImeComposing(e)) {
                  e.preventDefault();
                  void submit();
                }
              }}
            />
            <span className="nara-action-field-hint">
              {t('threadMenu.snooze.timeZone', { zone: timeZone })}
            </span>
          </label>
          {(!parsed || error) && (
            <div className="nara-action-modal-err">{error ?? t('threadMenu.snooze.invalidTime')}</div>
          )}
        </div>

        <div className="nara-action-modal-footer">
          <button type="button" className="nara-btn-ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="nara-btn-primary"
            disabled={busy || !parsed}
            onClick={() => void submit()}
          >
            {busy && (
              <span className="nara-spin" aria-hidden="true">
                <Loader2 size={13} />
              </span>
            )}
            <span>{t('threadMenu.snooze.title')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

/* ─── Tag Manager Modal ────────────────────────────────────────────────── */

export function ThreadTagManagerModal({
  thread,
  onClose,
  onTagsUpdated,
}: {
  thread: UnifiedThread;
  onClose: () => void;
  onTagsUpdated: (nextTags: TaskTag[], catalog: TaskTag[]) => void;
}) {
  const { t, tp } = useI18n();
  const [catalog, setCatalog] = useState<TaskTag[]>([]);
  const [selected, setSelected] = useState<TaskTag[]>(thread.tags ?? []);
  const [supportedColors, setSupportedColors] = useState<readonly TaskTagColor[]>(TASK_TAG_COLORS);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState<TaskTagColor>('blue');
  const [editingTag, setEditingTag] = useState<TaskTag | null>(null);
  const [editName, setEditName] = useState('');
  const [editColor, setEditColor] = useState<TaskTagColor>('blue');
  const [confirmDelete, setConfirmDelete] = useState<{
    tag: TaskTag;
    revision: number;
    count: number;
  } | null>(null);

  const modalRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  useModalFocusScope(
    modalRef,
    () => {
      if (busy) return;
      if (confirmDelete) {
        setConfirmDelete(null);
        return;
      }
      if (editingTag) {
        setEditingTag(null);
        return;
      }
      onClose();
    },
    closeBtnRef,
  );

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    void api
      .executeTaskTags(thread.executorId, { action: 'get', sessionIds: [thread.sessionId] })
      .then((res) => {
        if (!alive) return;
        setCatalog(res.tags);
        if (res.supportedColors && res.supportedColors.length > 0) {
          setSupportedColors(res.supportedColors);
        }
        const row = res.sessions.find((s) => s.sessionId === thread.sessionId);
        if (row) {
          setSelected(row.tags);
          onTagsUpdated(row.tags, res.tags);
        }
      })
      .catch((err) => {
        if (alive) setError(t(mapTagError(err, 'get')));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [thread.executorId, thread.sessionId]);

  const toggleTag = async (tag: TaskTag) => {
    if (busy || !thread.executorOnline) return;
    const isAttached = selected.some((s) => s.id === tag.id);
    setBusy(true);
    setError(null);
    try {
      const res = await api.executeTaskTags(thread.executorId, {
        action: isAttached ? 'detach' : 'attach',
        sessionIds: [thread.sessionId],
        tagIds: [tag.id],
      });
      setCatalog(res.tags);
      const next = res.sessions.find((s) => s.sessionId === thread.sessionId)?.tags ?? [];
      setSelected(next);
      onTagsUpdated(next, res.tags);
    } catch (err) {
      setError(t(mapTagError(err, isAttached ? 'detach' : 'attach')));
    } finally {
      setBusy(false);
    }
  };

  const handleCreate = async () => {
    const trimmed = newName.trim();
    if (!trimmed || busy || !thread.executorOnline) return;
    setBusy(true);
    setError(null);
    try {
      const created = await api.executeTaskTags(thread.executorId, {
        action: 'create',
        name: trimmed,
        color: newColor,
      });
      setCatalog(created.tags);
      setNewName('');
      const match = created.tags.find(
        (item) => item.name.toLowerCase() === trimmed.toLowerCase(),
      );
      if (match) {
        const attached = await api.executeTaskTags(thread.executorId, {
          action: 'attach',
          sessionIds: [thread.sessionId],
          tagIds: [match.id],
        });
        setCatalog(attached.tags);
        const next = attached.sessions.find((s) => s.sessionId === thread.sessionId)?.tags ?? selected;
        setSelected(next);
        onTagsUpdated(next, attached.tags);
      }
    } catch (err) {
      setError(t(mapTagError(err, 'create')));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveEdit = async () => {
    if (!editingTag || busy || !thread.executorOnline) return;
    const trimmed = editName.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    try {
      const revision = taskTagEditRevision(editingTag, catalog);
      const res = await api.executeTaskTags(thread.executorId, {
        action: 'update',
        tagId: editingTag.id,
        revision,
        name: trimmed,
        nameCustomized: true,
        color: editColor,
      });
      setCatalog(res.tags);
      const nextSelected = selected
        .map((s) => res.tags.find((c) => c.id === s.id) ?? s)
        .filter((s) => res.tags.some((c) => c.id === s.id));
      setSelected(nextSelected);
      onTagsUpdated(nextSelected, res.tags);
      setEditingTag(null);
    } catch (err) {
      setError(t(mapTagError(err, 'update')));
    } finally {
      setBusy(false);
    }
  };

  const handleRequestDelete = async (tag: TaskTag) => {
    if (busy || !thread.executorOnline) return;
    setBusy(true);
    setError(null);
    try {
      const preview = await api.executeTaskTags(thread.executorId, {
        action: 'previewDelete',
        tagId: tag.id,
      });
      setCatalog(preview.tags);
      const del = preview.deletion ?? { tagId: tag.id, revision: tag.revision, count: 0 };
      setConfirmDelete({ tag, revision: del.revision, count: del.count });
    } catch (err) {
      setError(t(mapTagError(err, 'previewDelete')));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!confirmDelete || busy || !thread.executorOnline) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.executeTaskTags(thread.executorId, {
        action: 'delete',
        tagId: confirmDelete.tag.id,
        revision: confirmDelete.revision,
        expectedCount: confirmDelete.count,
      });
      setCatalog(res.tags);
      const nextSelected = selected.filter((s) => s.id !== confirmDelete.tag.id);
      setSelected(nextSelected);
      onTagsUpdated(nextSelected, res.tags);
      setConfirmDelete(null);
    } catch (err) {
      setError(t(mapTagError(err, 'delete')));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="nara-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="nara-tag-manager-title"
    >
      <div className="nara-action-modal nara-tag-modal" ref={modalRef} tabIndex={-1}>
        <div className="nara-action-modal-head">
          <h3 id="nara-tag-manager-title" className="nara-action-modal-title">
            {t('tags.manageTitle')}
          </h3>
          <button
            ref={closeBtnRef}
            type="button"
            className="nara-icon-btn"
            disabled={busy}
            onClick={onClose}
            aria-label={t('newThread.close')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="nara-action-modal-body">
          {confirmDelete ? (
            <div className="nara-tag-confirm-box">
              <p className="nara-action-modal-desc">
                {confirmDelete.count > 0
                  ? tp(confirmDelete.count, 'tags.deleteConfirmWithCountOne', 'tags.deleteConfirmWithCount', {
                      name: resolveTagDisplayName(confirmDelete.tag, t),
                    })
                  : t('tags.deleteConfirm', {
                      name: resolveTagDisplayName(confirmDelete.tag, t),
                    })}
              </p>
              <div className="nara-action-modal-footer">
                <button
                  type="button"
                  className="nara-btn-ghost"
                  disabled={busy}
                  onClick={() => setConfirmDelete(null)}
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  className="nara-btn-danger"
                  disabled={busy}
                  onClick={() => void handleConfirmDelete()}
                >
                  {t('threadMenu.delete')}
                </button>
              </div>
            </div>
          ) : editingTag ? (
            <div className="nara-tag-edit-form">
              <input
                type="text"
                className="nara-action-input"
                value={editName}
                maxLength={80}
                placeholder={t('tags.namePlaceholder')}
                onChange={(e) => setEditName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !isImeComposing(e)) {
                    e.preventDefault();
                    void handleSaveEdit();
                  }
                }}
              />
              <div className="nara-tag-color-grid">
                {supportedColors.map((color) => (
                  <button
                    key={color}
                    type="button"
                    className={`nara-tag-swatch-btn ${editColor === color ? 'selected' : ''} ${color === 'white' ? 'is-white' : ''}`}
                    style={{ backgroundColor: tagSwatchColor(color) }}
                    onClick={() => setEditColor(color)}
                    aria-label={t(`tags.color.${color}` as MessageKey)}
                    title={t(`tags.color.${color}` as MessageKey)}
                    aria-pressed={editColor === color}
                  >
                    {editColor === color && <Check size={12} strokeWidth={2.6} />}
                  </button>
                ))}
              </div>
              <div className="nara-action-modal-footer">
                <button
                  type="button"
                  className="nara-btn-ghost"
                  disabled={busy}
                  onClick={() => setEditingTag(null)}
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  className="nara-btn-primary"
                  disabled={busy || !editName.trim()}
                  onClick={() => void handleSaveEdit()}
                >
                  {t('common.save')}
                </button>
              </div>
            </div>
          ) : (
            <>
              {loading ? (
                <div className="nara-action-modal-loading">
                  <span className="nara-spin" aria-hidden="true">
                    <Loader2 size={14} />
                  </span>
                  <span>{t('tags.loading')}</span>
                </div>
              ) : (
                <div className="nara-tag-list">
                  {catalog.map((tag) => {
                    const checked = selected.some((s) => s.id === tag.id);
                    const name = resolveTagDisplayName(tag, t);
                    return (
                      <div key={tag.id} className="nara-tag-list-row">
                        <button
                          type="button"
                          className="nara-tag-list-toggle"
                          disabled={busy || !thread.executorOnline}
                          onClick={() => void toggleTag(tag)}
                          aria-pressed={checked}
                        >
                          <span
                            className={`nara-tag-ball ${tag.color === 'white' || tag.color === 'none' ? 'is-white' : ''}`}
                            style={{ backgroundColor: tagSwatchColor(tag.color) }}
                          >
                            {checked && <Check size={10} strokeWidth={2.8} />}
                          </span>
                          <span className="nara-tag-list-name">{name}</span>
                        </button>
                        <div className="nara-tag-list-actions">
                          <button
                            type="button"
                            className="nara-icon-btn"
                            disabled={busy || !thread.executorOnline}
                            onClick={() => {
                              setEditingTag(tag);
                              setEditName(name);
                              setEditColor(tag.color === 'none' ? 'white' : tag.color);
                            }}
                            title={t('tags.edit')}
                            aria-label={t('tags.edit')}
                          >
                            <Pencil size={12} />
                          </button>
                          <button
                            type="button"
                            className="nara-icon-btn nara-icon-btn-danger"
                            disabled={busy || !thread.executorOnline}
                            onClick={() => void handleRequestDelete(tag)}
                            title={t('threadMenu.delete')}
                            aria-label={t('threadMenu.delete')}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                  {catalog.length === 0 && (
                    <div className="nara-action-modal-empty">{t('tags.empty')}</div>
                  )}
                </div>
              )}

              <div className="nara-tag-create-box">
                <div className="nara-tag-create-row">
                  <input
                    type="text"
                    className="nara-action-input"
                    value={newName}
                    maxLength={80}
                    placeholder={t('tags.newPlaceholder')}
                    disabled={busy || !thread.executorOnline}
                    onChange={(e) => setNewName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !isImeComposing(e)) {
                        e.preventDefault();
                        void handleCreate();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="nara-btn-primary"
                    disabled={busy || !newName.trim() || !thread.executorOnline}
                    onClick={() => void handleCreate()}
                  >
                    <Plus size={13} />
                    <span>{t('tags.create')}</span>
                  </button>
                </div>
                <div className="nara-tag-color-grid">
                  {supportedColors.map((color) => (
                    <button
                      key={color}
                      type="button"
                      className={`nara-tag-swatch-btn ${newColor === color ? 'selected' : ''} ${color === 'white' ? 'is-white' : ''}`}
                      style={{ backgroundColor: tagSwatchColor(color) }}
                      onClick={() => setNewColor(color)}
                      aria-label={t(`tags.color.${color}` as MessageKey)}
                      title={t(`tags.color.${color}` as MessageKey)}
                      aria-pressed={newColor === color}
                    >
                      {newColor === color && <Check size={12} strokeWidth={2.6} />}
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}

          {error && <div className="nara-action-modal-err">{error}</div>}
        </div>
      </div>
    </div>
  );
}

/* ─── Share / Manage Sharing Modal ─────────────────────────────────────── */

type ShareConfirmation =
  | { kind: 'close' }
  | { kind: 'remove'; memberId: string; displayName: string };

export function ThreadShareModal({
  thread,
  initialState,
  initialConfirm,
  onClose,
  onToast,
}: {
  thread: UnifiedThread;
  initialState?: SharedTaskHostState | null;
  initialConfirm?: 'close';
  onClose: () => void;
  onToast: (message: string, kind?: 'info' | 'error') => void;
}) {
  const { t } = useI18n();
  const [state, setState] = useState<SharedTaskHostState | null>(initialState ?? null);
  const [loading, setLoading] = useState(!initialState);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inviteCopied, setInviteCopied] = useState(false);
  const [confirmAction, setConfirmAction] = useState<ShareConfirmation | null>(
    initialConfirm === 'close' ? { kind: 'close' } : null,
  );
  const modalRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const confirmCancelRef = useRef<HTMLButtonElement | null>(null);

  useModalFocusScope(
    modalRef,
    () => {
      if (busy) return;
      if (confirmAction && initialConfirm !== 'close') {
        setConfirmAction(null);
        return;
      }
      onClose();
    },
    initialConfirm === 'close' ? confirmCancelRef : closeBtnRef,
  );

  useEffect(() => {
    if (confirmAction) {
      confirmCancelRef.current?.focus();
    }
  }, [confirmAction]);

  const refreshState = async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await api.invokeSharedTaskHost<SharedTaskHostState>(thread.executorId, {
        action: 'state',
        sessionId: thread.sessionId,
      });
      setState(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('threadMenu.share.unavailable'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (initialState) return;
    void refreshState();
  }, [thread.executorId, thread.sessionId]);

  const activeDetail: SharedTaskDetail | null =
    state?.detail?.status === 'active' ? state.detail : null;

  const copyInviteFor = async (sharedTaskId: string, title: string) => {
    const res = await api.invokeSharedTaskHost<{ invitation: string; invitationLink?: string }>(
      thread.executorId,
      { action: 'invite', sharedTaskId },
    );
    const text = res.invitationLink
      ? `${formatThreadDisplayTitle(title || thread.title, t)}\n${res.invitationLink}`
      : res.invitation;
    const copied = await copyTextToClipboard(text);
    if (copied) {
      setInviteCopied(true);
      setTimeout(() => setInviteCopied(false), 1800);
      onToast(t('threadMenu.share.inviteCopied'));
    } else {
      onToast(t('threadMenu.toast.copyFailed'), 'error');
    }
  };

  const handleStartSharing = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const opened = await api.invokeSharedTaskHost<{ sharedTaskId?: string }>(thread.executorId, {
        action: 'open',
        sessionId: thread.sessionId,
      });
      const next = await api.invokeSharedTaskHost<SharedTaskHostState>(thread.executorId, {
        action: 'state',
        sessionId: thread.sessionId,
      });
      setState(next);
      const sharedTaskId =
        next?.detail?.status === 'active'
          ? next.detail.sharedTaskId
          : typeof opened?.sharedTaskId === 'string' && opened.sharedTaskId.trim()
            ? opened.sharedTaskId
            : null;
      if (sharedTaskId) {
        await copyInviteFor(sharedTaskId, next?.detail?.title || thread.title);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('threadMenu.share.failed'));
    } finally {
      setBusy(false);
    }
  };

  const handleCopyInvite = async () => {
    if (!activeDetail || busy) return;
    setBusy(true);
    setError(null);
    try {
      await copyInviteFor(activeDetail.sharedTaskId, activeDetail.title);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('threadMenu.share.failed'));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmRemoveMember = async (memberId: string) => {
    if (!activeDetail || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.invokeSharedTaskHost(thread.executorId, {
        action: 'remove',
        sharedTaskId: activeDetail.sharedTaskId,
        memberId,
      });
      setConfirmAction(null);
      await refreshState();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('threadMenu.share.failed'));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmStopSharing = async () => {
    if (!activeDetail || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.invokeSharedTaskHost(thread.executorId, {
        action: 'close',
        sharedTaskId: activeDetail.sharedTaskId,
      });
      onToast(t('threadMenu.share.stopped'));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('threadMenu.share.failed'));
      setBusy(false);
    }
  };

  return (
    <div
      className="nara-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="nara-share-thread-title"
    >
      <div className="nara-action-modal" ref={modalRef} tabIndex={-1}>
        <div className="nara-action-modal-head">
          <h3 id="nara-share-thread-title" className="nara-action-modal-title">
            <Users size={15} />
            <span>{t('threadMenu.share.title')}</span>
          </h3>
          <button
            ref={closeBtnRef}
            type="button"
            className="nara-icon-btn"
            disabled={busy}
            onClick={onClose}
            aria-label={t('newThread.close')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="nara-action-modal-body">
          {loading ? (
            <div className="nara-action-modal-loading">
              <span className="nara-spin" aria-hidden="true">
                <Loader2 size={14} />
              </span>
              <span>{t('threadMenu.share.loading')}</span>
            </div>
          ) : activeDetail && confirmAction?.kind === 'close' ? (
            <p className="nara-action-modal-desc">
              {t('threadMenu.share.confirmStopDesc', {
                title: formatThreadDisplayTitle(activeDetail.title || thread.title, t),
              })}
            </p>
          ) : activeDetail && confirmAction?.kind === 'remove' ? (
            <p className="nara-action-modal-desc">
              {t('threadMenu.share.confirmRemoveMemberDesc', {
                name: confirmAction.displayName,
                title: formatThreadDisplayTitle(activeDetail.title || thread.title, t),
              })}
            </p>
          ) : activeDetail ? (
            <>
              <p className="nara-action-modal-desc">
                {t('threadMenu.share.activeDesc', {
                  title: formatThreadDisplayTitle(activeDetail.title || thread.title, t),
                })}
              </p>

              <div className="nara-share-members">
                <div className="nara-share-section-label">{t('threadMenu.share.members')}</div>
                {activeDetail.memberLabels.length === 0 ? (
                  <div className="nara-action-modal-empty">{t('threadMenu.share.noMembers')}</div>
                ) : (
                  activeDetail.memberLabels.map((m) => (
                    <div key={m.memberId} className="nara-share-member-row">
                      <span className="nara-share-member-name">{m.displayName}</span>
                      <button
                        type="button"
                        className="nara-icon-btn nara-icon-btn-danger"
                        disabled={busy}
                        onClick={() =>
                          setConfirmAction({
                            kind: 'remove',
                            memberId: m.memberId,
                            displayName: m.displayName,
                          })
                        }
                        title={t('threadMenu.share.removeMember')}
                        aria-label={t('threadMenu.share.removeMember')}
                      >
                        <UserMinus size={13} />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </>
          ) : state && !state.available ? (
            <p className="nara-action-modal-desc">{t('threadMenu.share.unavailable')}</p>
          ) : (
            <p className="nara-action-modal-desc">
              {t('threadMenu.share.inactiveDesc', { title: formatThreadDisplayTitle(thread.title, t) })}
            </p>
          )}

          {error && <div className="nara-action-modal-err">{error}</div>}
        </div>

        <div className="nara-action-modal-footer">
          {activeDetail && confirmAction?.kind === 'close' ? (
            <>
              <button
                ref={confirmCancelRef}
                type="button"
                className="nara-btn-ghost"
                disabled={busy}
                onClick={() => {
                  if (initialConfirm === 'close') onClose();
                  else setConfirmAction(null);
                }}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="nara-btn-danger"
                disabled={busy}
                onClick={() => void handleConfirmStopSharing()}
              >
                {busy && (
                  <span className="nara-spin" aria-hidden="true">
                    <Loader2 size={13} />
                  </span>
                )}
                <span>{t('threadMenu.share.stopSharing')}</span>
              </button>
            </>
          ) : activeDetail && confirmAction?.kind === 'remove' ? (
            <>
              <button
                ref={confirmCancelRef}
                type="button"
                className="nara-btn-ghost"
                disabled={busy}
                onClick={() => setConfirmAction(null)}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="nara-btn-danger"
                disabled={busy}
                onClick={() => void handleConfirmRemoveMember(confirmAction.memberId)}
              >
                {busy && (
                  <span className="nara-spin" aria-hidden="true">
                    <Loader2 size={13} />
                  </span>
                )}
                <span>{t('threadMenu.share.removeMember')}</span>
              </button>
            </>
          ) : activeDetail ? (
            <>
              <button
                type="button"
                className="nara-btn-danger"
                disabled={busy}
                onClick={() => setConfirmAction({ kind: 'close' })}
              >
                {t('threadMenu.share.stopSharing')}
              </button>
              <button
                type="button"
                className="nara-btn-primary"
                disabled={busy}
                onClick={() => void handleCopyInvite()}
              >
                {inviteCopied ? <Check size={13} /> : <Copy size={13} />}
                <span>
                  {inviteCopied ? t('threadMenu.share.inviteCopied') : t('threadMenu.share.copyInvite')}
                </span>
              </button>
            </>
          ) : (
            <>
              <button type="button" className="nara-btn-ghost" disabled={busy} onClick={onClose}>
                {t('common.cancel')}
              </button>
              {(!state || state.available) && (
                <button
                  type="button"
                  className="nara-btn-primary"
                  disabled={busy || loading || !thread.executorOnline}
                  onClick={() => void handleStartSharing()}
                >
                  {busy ? (
                    <span className="nara-spin" aria-hidden="true">
                      <Loader2 size={13} />
                    </span>
                  ) : (
                    <Link2 size={13} />
                  )}
                  <span>{t('threadMenu.share.startAndCopy')}</span>
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/* ─── Fork Session Confirmation Modal (Desktop-aligned) ────────────────── */

export function formatForkErrorMessage(
  error: unknown,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
): string {
  const code = extractForkErrorCode(error);
  switch (code) {
    case 'SOURCE_NEVER_RAN':
      return t('messageActionBar.forkErrors.sourceNeverRan');
    case 'NO_PRIOR_ASSISTANT':
      return t('messageActionBar.forkErrors.noPriorAssistant');
    case 'FORK_UNSUPPORTED_HISTORY':
    case 'UNSUPPORTED_HISTORY':
    case 'REMOTE_NOT_SUPPORTED':
      return t('messageActionBar.forkErrors.unsupportedHistory');
    case 'CODEX_FORK_STATE_UNAVAILABLE':
      return t('messageActionBar.forkErrors.codexStateUnavailable');
    case 'FORK_OUTCOME_UNKNOWN':
      return t('messageActionBar.forkErrors.outcomeUnknown');
    default:
      return t('messageActionBar.forkErrors.generic');
  }
}

export function ForkSessionConfirmModal({
  onClose,
  onConfirm,
}: {
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);
  useModalFocusScope(
    modalRef,
    () => {
      if (!busy) onClose();
    },
    confirmBtnRef,
  );

  const handleConfirm = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (err) {
      setError(formatForkErrorMessage(err, t));
      setBusy(false);
    }
  };

  return (
    <div
      className="nara-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="nara-fork-session-title"
    >
      <div className="nara-action-modal nara-confirm-dialog" ref={modalRef} tabIndex={-1}>
        <h3 id="nara-fork-session-title" className="nara-confirm-dialog-title">
          {t('messageActionBar.forkConfirmTitle')}
        </h3>
        <p className="nara-confirm-dialog-desc">
          {t('messageActionBar.forkConfirmDescription')}
        </p>
        {error && (
          <div className="nara-action-modal-err" role="alert">
            {error}
          </div>
        )}
        <div className="nara-confirm-dialog-footer">
          <button
            type="button"
            className="nara-confirm-pill-cancel"
            disabled={busy}
            onClick={onClose}
          >
            {t('messageActionBar.forkCancel')}
          </button>
          <button
            ref={confirmBtnRef}
            type="button"
            className="nara-confirm-pill-primary"
            disabled={busy}
            onClick={() => void handleConfirm()}
          >
            {busy && (
              <span className="nara-spin" aria-hidden="true">
                <Loader2 size={13} />
              </span>
            )}
            <span>{t('messageActionBar.forkConfirm')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

/* ─── Delete Message Confirmation Modal ────────────────────────────────── */

export function DeleteMessageConfirmModal({
  onClose,
  onConfirm,
}: {
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  useModalFocusScope(
    modalRef,
    () => {
      if (!busy) onClose();
    },
    cancelBtnRef,
  );

  const handleConfirm = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (err) {
      const code = extractForkErrorCode(err);
      setError(
        code === 'SESSION_RUNNING'
          ? t('messageActionBar.deleteBusy')
          : t('messageActionBar.deleteFailed'),
      );
      setBusy(false);
    }
  };

  return (
    <div
      className="nara-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="nara-delete-message-title"
    >
      <div className="nara-action-modal nara-confirm-dialog" ref={modalRef} tabIndex={-1}>
        <h3 id="nara-delete-message-title" className="nara-confirm-dialog-title">
          {t('messageActionBar.deleteConfirmTitle')}
        </h3>
        <p className="nara-confirm-dialog-desc">
          {t('messageActionBar.deleteConfirmDescription')}
        </p>
        {error && (
          <div className="nara-action-modal-err" role="alert">
            {error}
          </div>
        )}
        <div className="nara-confirm-dialog-footer">
          <button
            ref={cancelBtnRef}
            type="button"
            className="nara-confirm-pill-cancel"
            disabled={busy}
            onClick={onClose}
          >
            {t('messageActionBar.deleteCancel')}
          </button>
          <button
            type="button"
            className="nara-confirm-pill-danger"
            disabled={busy}
            onClick={() => void handleConfirm()}
          >
            {busy && (
              <span className="nara-spin" aria-hidden="true">
                <Loader2 size={13} />
              </span>
            )}
            <span>{t('messageActionBar.deleteConfirm')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export function RunningTaskMoveModal({
  name,
  onChoose,
}: {
  name: string;
  onChoose: (choice: 'wait' | 'stop' | null) => void;
}) {
  const { t } = useI18n();
  const modalRef = useRef<HTMLDivElement | null>(null);
  const waitBtnRef = useRef<HTMLButtonElement | null>(null);
  useModalFocusScope(modalRef, () => onChoose(null), waitBtnRef);

  return (
    <div
      className="nara-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="nara-running-move-title"
      aria-describedby="nara-running-move-desc"
    >
      <div className="nara-action-modal nara-confirm-dialog" ref={modalRef} tabIndex={-1}>
        <h3 id="nara-running-move-title" className="nara-confirm-dialog-title">
          {t('threadMove.running.title')}
        </h3>
        <p id="nara-running-move-desc" className="nara-confirm-dialog-desc">
          {t('threadMove.running.description', { name })}
        </p>
        <div className="nara-confirm-dialog-footer nara-confirm-dialog-footer-wrap">
          <button type="button" className="nara-confirm-pill-cancel" onClick={() => onChoose(null)}>
            {t('common.cancel')}
          </button>
          <button type="button" className="nara-confirm-pill-danger" onClick={() => onChoose('stop')}>
            {t('threadMove.running.stop')}
          </button>
          <button
            ref={waitBtnRef}
            type="button"
            className="nara-confirm-pill-primary"
            onClick={() => onChoose('wait')}
          >
            {t('threadMove.running.wait')}
          </button>
        </div>
      </div>
    </div>
  );
}
