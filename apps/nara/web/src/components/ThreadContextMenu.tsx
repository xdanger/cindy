import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  ArchiveRestore,
  Bell,
  Check,
  CheckCheck,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  FolderClosed,
  FolderInput,
  Link2,
  Loader2,
  MessageCircle,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Sparkles,
  Split,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import {
  reconcileTaskTags,
  taskTagErrorKey,
  type TaskTag,
  type TaskTagColor,
} from '@cindy/maker-shared';
import { INDEFINITE_SNOOZE_UNTIL } from '@cindy/maker-shared/live-task-priority';
import {
  formatTaskSnoozeTime,
  taskSnoozeOptions,
  type TaskSnoozeOption,
} from '@cindy/maker-shared/task-snooze-options';
import type { SharedTaskHostState } from '@cindy/device-link';
import { api } from '../api';
import { formatLocalizedList, useI18n, type MessageKey } from '../i18n';
import {
  computeContextMenuPosition,
  computeSubmenuPosition,
  normalizeProjectComparePath,
  resolveTagDisplayName,
  resolveThreadMenuCapabilities,
  type Point,
} from '../threadContextMenuModel';
import type { RunnerProjectOption, UnifiedThread, WorktreeRemovalPreflight } from '../types';
import { isImeComposing } from './ComposerPickers';

type OpenSubmenu = 'snooze' | 'move' | 'share' | null;

const SNOOZE_OPTION_LABEL_KEYS: Record<TaskSnoozeOption['id'], MessageKey> = {
  oneHour: 'threadMenu.snooze.oneHour',
  threeHours: 'threadMenu.snooze.threeHours',
  thisEvening: 'threadMenu.snooze.thisEvening',
  tomorrow: 'threadMenu.snooze.tomorrow',
  nextWeek: 'threadMenu.snooze.nextWeek',
};

const TAG_QUICK_ERROR_MAP: Record<string, MessageKey> = {
  unavailable: 'tags.err.unavailable',
  offline: 'tags.err.offline',
  conflict: 'tags.err.conflict',
  favoritesFull: 'tags.err.favoritesFull',
  alreadyExists: 'tags.err.alreadyExists',
  remoteBusy: 'tags.err.remoteBusy',
  loadFailed: 'tags.err.loadFailed',
  failed: 'tags.err.failed',
};

let tagCatalogAuthScope = '';
let tagCatalogGeneration = 0;
const tagCatalogCache = new Map<string, TaskTag[]>();

function tagCatalogCacheKey(authScopeKey: string, executorId: string): string {
  return `${authScopeKey}\0${executorId}`;
}

export function syncTagCatalogAuthScope(authScopeKey: string): void {
  if (authScopeKey === tagCatalogAuthScope) return;
  tagCatalogAuthScope = authScopeKey;
  tagCatalogGeneration += 1;
  tagCatalogCache.clear();
}

export function getTagCatalogGeneration(): number {
  return tagCatalogGeneration;
}

export function getCachedTagCatalog(authScopeKey: string, executorId: string): TaskTag[] {
  if (!authScopeKey || authScopeKey !== tagCatalogAuthScope) return [];
  return tagCatalogCache.get(tagCatalogCacheKey(authScopeKey, executorId)) ?? [];
}

export function updateCachedTagCatalog(
  authScopeKey: string,
  executorId: string,
  tags: TaskTag[],
  expectedGeneration?: number,
): void {
  if (!authScopeKey || authScopeKey !== tagCatalogAuthScope) return;
  if (expectedGeneration !== undefined && expectedGeneration !== tagCatalogGeneration) return;
  tagCatalogCache.set(tagCatalogCacheKey(authScopeKey, executorId), tags);
}

function tagSwatchColor(color: TaskTagColor): string {
  const resolved = color === 'none' || color === 'white' ? 'white' : color;
  return `var(--nara-tag-${resolved})`;
}

/* ─── Compact Tag Dots for Thread Rows ─────────────────────────────────── */

/** The tag color a thread title takes: its first tag's. Older hosts send white as `none`. */
export function threadTitleTagColor(tags?: readonly TaskTag[]): TaskTagColor | undefined {
  const color = tags?.[0]?.color;
  return color === 'none' ? 'white' : color;
}

export function ThreadTagDots({ tags }: { tags?: readonly TaskTag[] }) {
  const { locale, t } = useI18n();
  if (!tags || tags.length === 0) return null;
  const visible = tags.slice(0, 4);
  const label = formatLocalizedList(
    tags.map((tag) => resolveTagDisplayName(tag, t)),
    locale,
  );
  return (
    <span className="nara-thread-tag-dots" aria-label={label} title={label}>
      {visible.map((tag) => (
        <span
          key={tag.id}
          className={`nara-thread-tag-dot ${tag.color === 'white' || tag.color === 'none' ? 'is-white' : ''}`}
          style={{ backgroundColor: tagSwatchColor(tag.color) }}
        />
      ))}
    </span>
  );
}

/* ─── Inline Thread Rename Input (with AI Sparkles Regenerate) ─────────── */

export function InlineThreadRename({
  thread,
  initialTitle,
  onCommit,
  onCancel,
  onError,
}: {
  thread: UnifiedThread;
  initialTitle: string;
  onCommit: (nextTitle: string) => void;
  onCancel: () => void;
  onError?: (message: string) => void;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(initialTitle);
  const [generating, setGenerating] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const committedRef = useRef(false);
  const mountedRef = useRef(true);
  const latestRef = useRef({ value, onCommit });
  latestRef.current = { value, onCommit };

  const commit = useCallback(
    (raw: string) => {
      if (committedRef.current) return;
      committedRef.current = true;
      onCommit(raw.trim());
    },
    [onCommit],
  );

  const cancel = useCallback(() => {
    if (committedRef.current) return;
    committedRef.current = true;
    onCancel();
  }, [onCancel]);

  useEffect(() => {
    mountedRef.current = true;
    const el = inputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const onOutsidePointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        commit(latestRef.current.value);
      }
    };
    document.addEventListener('pointerdown', onOutsidePointerDown, true);
    return () => document.removeEventListener('pointerdown', onOutsidePointerDown, true);
  }, [commit]);

  const handleRegenerate = async () => {
    if (generating || !thread.executorOnline) return;
    setGenerating(true);
    try {
      const res = await api.regenerateThreadTitle(thread.id);
      if (!mountedRef.current || committedRef.current) return;
      if (res.title) {
        setValue(res.title);
        requestAnimationFrame(() => {
          inputRef.current?.focus();
          inputRef.current?.select();
        });
      } else {
        onError?.(t('threadMenu.rename.regenerateFailed'));
      }
    } catch {
      if (mountedRef.current && !committedRef.current) {
        onError?.(t('threadMenu.rename.regenerateFailed'));
      }
    } finally {
      if (mountedRef.current) setGenerating(false);
    }
  };

  return (
    <div
      ref={wrapRef}
      className="nara-inline-rename"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        // Preserve native text editing context menu (cut/copy/paste) without bubbling to row.
        e.stopPropagation();
      }}
    >
      <input
        ref={inputRef}
        type="text"
        className="nara-inline-rename-input"
        value={value}
        aria-label={t('threadMenu.rename.inputAria')}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            commit(value);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            cancel();
          }
        }}
        onBlur={(e) => {
          const next = e.relatedTarget as Node | null;
          if (next && wrapRef.current?.contains(next)) return;
          commit(value);
        }}
      />
      {thread.executorOnline && (
        <button
          type="button"
          className="nara-inline-rename-magic"
          disabled={generating}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void handleRegenerate()}
          title={t('threadMenu.rename.regenerate')}
          aria-label={t('threadMenu.rename.regenerate')}
        >
          {generating ? (
            <span className="nara-spin" aria-hidden="true">
              <Loader2 size={12} />
            </span>
          ) : (
            <Sparkles size={12} />
          )}
        </button>
      )}
    </div>
  );
}

/* ─── Amp-Style Floating Thread Context Menu ───────────────────────────── */

export interface ThreadContextMenuProps {
  thread: UnifiedThread;
  authScopeKey: string;
  position: Point;
  isMainBuddyThread?: boolean;
  onClose: () => void;
  onMarkRead?: (thread: UnifiedThread) => void;
  onTogglePin: (thread: UnifiedThread) => void;
  onSnooze: (thread: UnifiedThread, untilIso: string | null) => void;
  onOpenCustomSnooze: (thread: UnifiedThread) => void;
  onStartRename: (thread: UnifiedThread) => void;
  onFork?: (thread: UnifiedThread) => void;
  onTagsChanged: (thread: UnifiedThread, nextTags: TaskTag[], catalog: TaskTag[]) => void;
  onOpenTagManager: (thread: UnifiedThread) => void;
  onCopyLink: (thread: UnifiedThread) => void;
  onOpenInNewTab: (thread: UnifiedThread) => void;
  onOpenShareModal: (thread: UnifiedThread, state: SharedTaskHostState | null) => void;
  onCopyShareInvite: (thread: UnifiedThread, sharedTaskId: string, title: string) => void;
  onRequestStopSharing: (thread: UnifiedThread, state: SharedTaskHostState | null) => void;
  onMoveToProject: (thread: UnifiedThread, workingDir: string | null, projectName?: string) => void;
  onArchiveToggle: (
    thread: UnifiedThread,
    preflightHint?: WorktreeRemovalPreflight | null,
  ) => void;
  onRequestDelete: (
    thread: UnifiedThread,
    preflightHint?: WorktreeRemovalPreflight | null,
  ) => void;
  onError?: (message: string) => void;
}

export function ThreadContextMenu({
  thread,
  authScopeKey,
  position,
  isMainBuddyThread = false,
  onClose,
  onMarkRead,
  onTogglePin,
  onSnooze,
  onOpenCustomSnooze,
  onStartRename,
  onFork,
  onTagsChanged,
  onOpenTagManager,
  onCopyLink,
  onOpenInNewTab,
  onOpenShareModal,
  onCopyShareInvite,
  onRequestStopSharing,
  onMoveToProject,
  onArchiveToggle,
  onRequestDelete,
  onError,
}: ThreadContextMenuProps) {
  const { locale, t } = useI18n();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const submenuRef = useRef<HTMLDivElement | null>(null);
  const snoozeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const shareTriggerRef = useRef<HTMLButtonElement | null>(null);
  const moveTriggerRef = useRef<HTMLButtonElement | null>(null);
  const closeSubmenuTimerRef = useRef<number | null>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const didInitialFocusRef = useRef(false);
  const focusSubmenuPendingRef = useRef(false);

  const [menuNow] = useState(() => new Date());
  const [coords, setCoords] = useState<Point>(position);
  const [positioned, setPositioned] = useState(false);
  const [openSubmenu, setOpenSubmenu] = useState<OpenSubmenu>(null);
  const [submenuCoords, setSubmenuCoords] = useState<Point | null>(null);

  // Lazy-loaded metadata for the targeted thread
  const [tags, setTags] = useState<TaskTag[]>(() =>
    getCachedTagCatalog(authScopeKey, thread.executorId),
  );
  const [selectedTags, setSelectedTags] = useState<TaskTag[]>(thread.tags ?? []);
  const [tagsUnavailable, setTagsUnavailable] = useState(false);
  const [tagsBusy, setTagsBusy] = useState(false);
  const [hoveredTagId, setHoveredTagId] = useState<string | null>(null);

  const [sharingState, setSharingState] = useState<SharedTaskHostState | null>(null);
  const [projects, setProjects] = useState<RunnerProjectOption[] | null>(null);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsError, setProjectsError] = useState(false);
  const [projectsRetrySeq, setProjectsRetrySeq] = useState(0);
  const preflightRef = useRef<WorktreeRemovalPreflight | null>(null);

  const caps = useMemo(
    () =>
      resolveThreadMenuCapabilities(thread, {
        isMainBuddyThread,
        nowMs: menuNow.getTime(),
      }),
    [thread, isMainBuddyThread, menuNow],
  );

  const snoozePresets = useMemo(() => taskSnoozeOptions(menuNow), [menuNow]);

  // Capture the trigger element that had focus when the menu opened and restore it on dismiss
  // unless an action moved focus to another interactive surface (e.g. a modal or inline rename).
  useEffect(() => {
    previouslyFocusedRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      const restoreTarget = previouslyFocusedRef.current;
      const active = document.activeElement;
      const menuEl = menuRef.current;
      const subEl = submenuRef.current;
      const focusWasInMenu =
        !active ||
        active === document.body ||
        Boolean(menuEl?.contains(active)) ||
        Boolean(subEl?.contains(active));
      if (focusWasInMenu && restoreTarget?.isConnected) {
        queueMicrotask(() => {
          const current = document.activeElement;
          if (restoreTarget.isConnected && (!current || current === document.body)) {
            restoreTarget.focus();
          }
        });
      }
    };
  }, []);

  // Track mount state so in-flight async writes never touch state after unmount.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset per-thread state when right-clicking a different thread while open.
  // Run in useLayoutEffect before positioning and skip initial mount so positioned never gets stuck false.
  const prevTargetKeyRef = useRef(`${authScopeKey}\0${thread.id}`);
  const targetSwitchSeqRef = useRef(0);
  useLayoutEffect(() => {
    const nextKey = `${authScopeKey}\0${thread.id}`;
    if (prevTargetKeyRef.current === nextKey) return;
    prevTargetKeyRef.current = nextKey;
    targetSwitchSeqRef.current += 1;
    didInitialFocusRef.current = false;
    focusSubmenuPendingRef.current = false;
    setOpenSubmenu(null);
    setSubmenuCoords(null);
    setTags(getCachedTagCatalog(authScopeKey, thread.executorId));
    setSelectedTags(thread.tags ?? []);
    setTagsBusy(false);
    setTagsUnavailable(false);
    setHoveredTagId(null);
    setSharingState(null);
    setProjects(null);
    setProjectsLoading(false);
    setProjectsError(false);
    preflightRef.current = null;
  }, [thread.id, thread.executorId, authScopeKey]);

  // Prefetch dirty worktree check on menu open (non-blocking).
  useEffect(() => {
    if (caps.writesBlocked || isMainBuddyThread) return;
    let alive = true;
    void api
      .getWorktreeRemovalPreview(thread.id)
      .then((res) => {
        if (alive) preflightRef.current = res;
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [thread.id, caps.writesBlocked, isMainBuddyThread]);

  // Load task tags for this runner/session when menu opens.
  useEffect(() => {
    if (!caps.canTag || caps.writesBlocked || !authScopeKey) return;
    let alive = true;
    const capturedScope = authScopeKey;
    const capturedGen = getTagCatalogGeneration();
    void api
      .executeTaskTags(thread.executorId, { action: 'get', sessionIds: [thread.sessionId] })
      .then((res) => {
        if (!alive || capturedGen !== getTagCatalogGeneration()) return;
        updateCachedTagCatalog(capturedScope, thread.executorId, res.tags, capturedGen);
        setTags(res.tags);
        const row = res.sessions.find((s) => s.sessionId === thread.sessionId);
        if (row) {
          setSelectedTags(row.tags);
        } else {
          setSelectedTags((prev) => reconcileTaskTags(prev, res.tags));
        }
      })
      .catch((err) => {
        if (!alive || capturedGen !== getTagCatalogGeneration()) return;
        if (taskTagErrorKey(err, 'get') === 'unavailable') {
          setTagsUnavailable(true);
        }
      });
    return () => {
      alive = false;
    };
  }, [caps.canTag, caps.writesBlocked, authScopeKey, thread.executorId, thread.sessionId]);

  // Load shared task state lazily when menu opens.
  useEffect(() => {
    if (!caps.canShare || caps.writesBlocked) return;
    let alive = true;
    void api
      .invokeSharedTaskHost<SharedTaskHostState>(thread.executorId, {
        action: 'state',
        sessionId: thread.sessionId,
      })
      .then((res) => {
        if (alive) setSharingState(res);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [caps.canShare, caps.writesBlocked, thread.executorId, thread.sessionId]);

  // Load runner projects lazily when "Move to project" submenu opens.
  useEffect(() => {
    if (openSubmenu !== 'move' || projects !== null || caps.writesBlocked) return;
    let alive = true;
    setProjectsLoading(true);
    setProjectsError(false);
    void api
      .getRunnerProjects(thread.executorId)
      .then((rows) => {
        if (alive) setProjects(rows);
      })
      .catch(() => {
        if (alive) setProjectsError(true);
      })
      .finally(() => {
        if (alive) setProjectsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [openSubmenu, projects, caps.writesBlocked, thread.executorId, projectsRetrySeq]);

  // Position root menu within viewport bounds.
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const next = computeContextMenuPosition(
      position,
      { width: rect.width, height: rect.height },
      { width: window.innerWidth, height: window.innerHeight },
      8,
    );
    setCoords(next);
    setPositioned(true);
  }, [thread.id, position, tags.length, tagsUnavailable, sharingState]);

  // Position active flyout submenu beside its trigger.
  useLayoutEffect(() => {
    if (!openSubmenu) {
      setSubmenuCoords(null);
      return;
    }
    const triggerEl =
      openSubmenu === 'snooze'
        ? snoozeTriggerRef.current
        : openSubmenu === 'share'
          ? shareTriggerRef.current
          : moveTriggerRef.current;
    const subEl = submenuRef.current;
    if (!triggerEl || !subEl) return;
    const tRect = triggerEl.getBoundingClientRect();
    const sRect = subEl.getBoundingClientRect();
    setSubmenuCoords(
      computeSubmenuPosition(
        {
          left: tRect.left,
          top: tRect.top,
          right: tRect.right,
          bottom: tRect.bottom,
          width: tRect.width,
          height: tRect.height,
        },
        { width: sRect.width, height: sRect.height },
        { width: window.innerWidth, height: window.innerHeight },
        4,
        8,
      ),
    );
  }, [openSubmenu, projects, projectsLoading, projectsError, coords]);

  // Move keyboard focus into the root menu once visible so Arrow/Enter/Escape work immediately.
  useEffect(() => {
    if (!positioned || didInitialFocusRef.current) return;
    const menuEl = menuRef.current;
    if (!menuEl) return;
    didInitialFocusRef.current = true;
    const first = menuEl.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
    if (first) {
      first.focus();
    } else {
      menuEl.focus();
    }
  }, [positioned, thread.id]);

  // Focus the first enabled item in an opened submenu once it is visible and positioned.
  useEffect(() => {
    if (!openSubmenu || !submenuCoords) return;
    const subEl = submenuRef.current;
    if (!subEl) return;
    if (focusSubmenuPendingRef.current) {
      focusSubmenuPendingRef.current = false;
      const first = subEl.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
      if (first) {
        first.focus();
      } else {
        subEl.focus();
      }
      return;
    }
    if (openSubmenu === 'move' && !projectsLoading && document.activeElement === subEl) {
      const first = subEl.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
      first?.focus();
    }
  }, [openSubmenu, submenuCoords, projects, projectsLoading, projectsError]);

  const getSubmenuTrigger = (sub: OpenSubmenu): HTMLButtonElement | null =>
    sub === 'snooze'
      ? snoozeTriggerRef.current
      : sub === 'share'
        ? shareTriggerRef.current
        : sub === 'move'
          ? moveTriggerRef.current
          : null;

  // Dismiss on outside click, Escape, scroll, blur, or resize.
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        (menuRef.current && target && menuRef.current.contains(target)) ||
        (submenuRef.current && target && submenuRef.current.contains(target))
      ) {
        return;
      }
      // When right-clicking another thread row while open, let its contextmenu handler
      // seamlessly reposition this menu without unmount/remount flicker.
      if (
        e.button === 2 &&
        target instanceof Element &&
        target.closest('.nara-thread-row')
      ) {
        return;
      }
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImeComposing(e)) {
        e.preventDefault();
        e.stopPropagation();
        if (openSubmenu) {
          const trigger = getSubmenuTrigger(openSubmenu);
          setOpenSubmenu(null);
          trigger?.focus();
        } else {
          onClose();
        }
      }
    };
    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (
        (menuRef.current && target && menuRef.current.contains(target)) ||
        (submenuRef.current && target && submenuRef.current.contains(target))
      ) {
        return;
      }
      onClose();
    };
    const onBlurOrResize = () => onClose();

    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onBlurOrResize);
    window.addEventListener('blur', onBlurOrResize);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onBlurOrResize);
      window.removeEventListener('blur', onBlurOrResize);
    };
  }, [onClose, openSubmenu]);

  useEffect(() => {
    return () => {
      if (closeSubmenuTimerRef.current !== null) {
        window.clearTimeout(closeSubmenuTimerRef.current);
      }
    };
  }, []);

  const cancelPendingSubmenuClose = () => {
    if (closeSubmenuTimerRef.current !== null) {
      window.clearTimeout(closeSubmenuTimerRef.current);
      closeSubmenuTimerRef.current = null;
    }
  };

  const scheduleSubmenuClose = () => {
    cancelPendingSubmenuClose();
    closeSubmenuTimerRef.current = window.setTimeout(() => {
      setOpenSubmenu(null);
      closeSubmenuTimerRef.current = null;
    }, 160);
  };

  const activateSubmenu = (sub: OpenSubmenu, focusFirst = false) => {
    cancelPendingSubmenuClose();
    focusSubmenuPendingRef.current = Boolean(sub && focusFirst);
    if (sub && sub === openSubmenu && focusFirst) {
      const subEl = submenuRef.current;
      if (subEl) {
        focusSubmenuPendingRef.current = false;
        const first = subEl.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
        if (first) first.focus();
        else subEl.focus();
      }
      return;
    }
    setOpenSubmenu(sub);
  };

  const handleMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const container = e.currentTarget;
    const items = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];
    if (e.key === 'ArrowLeft' && container === submenuRef.current) {
      e.preventDefault();
      const returnTarget = getSubmenuTrigger(openSubmenu);
      setOpenSubmenu(null);
      returnTarget?.focus();
      return;
    }
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = items[(idx + 1) % items.length];
      next?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = items[(idx - 1 + items.length) % items.length];
      prev?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  const toggleTagQuick = async (tag: TaskTag) => {
    if (tagsBusy || caps.writesBlocked || !authScopeKey) return;
    const attached = selectedTags.some((tItem) => tItem.id === tag.id);
    const action = attached ? 'detach' : 'attach';
    const capturedScope = authScopeKey;
    const capturedThread = thread;
    const capturedSwitchSeq = targetSwitchSeqRef.current;
    const capturedGen = getTagCatalogGeneration();
    setTagsBusy(true);
    try {
      const res = await api.executeTaskTags(capturedThread.executorId, {
        action,
        sessionIds: [capturedThread.sessionId],
        tagIds: [tag.id],
      });
      if (capturedGen !== getTagCatalogGeneration()) return;
      updateCachedTagCatalog(capturedScope, capturedThread.executorId, res.tags, capturedGen);
      const next = res.sessions.find((s) => s.sessionId === capturedThread.sessionId)?.tags ?? [];
      onTagsChanged(capturedThread, next, res.tags);
      if (mountedRef.current && targetSwitchSeqRef.current === capturedSwitchSeq) {
        setTags(res.tags);
        setSelectedTags(next);
      }
    } catch (err) {
      if (capturedGen !== getTagCatalogGeneration()) return;
      const errKey = taskTagErrorKey(err, action);
      onError?.(t(TAG_QUICK_ERROR_MAP[errKey] ?? 'tags.err.failed'));
    } finally {
      if (mountedRef.current && targetSwitchSeqRef.current === capturedSwitchSeq) {
        setTagsBusy(false);
      }
    }
  };

  const activeShareDetail =
    sharingState?.detail?.status === 'active' ? sharingState.detail : null;
  const shareExplicitlyUnavailable = sharingState !== null && !sharingState.available;

  const currentProjectNorm = normalizeProjectComparePath(
    thread.workspaceKind === 'dialogue' ? null : (thread.projectDir ?? thread.workingDir),
  );
  const isDialogue = thread.workspaceKind === 'dialogue' || !currentProjectNorm;

  const hoveredTag = tags.find((tItem) => tItem.id === hoveredTagId) ?? null;
  const tagHeaderText = hoveredTag
    ? t(
        selectedTags.some((s) => s.id === hoveredTag.id)
          ? 'tags.removeLabel'
          : 'tags.addLabel',
        { name: resolveTagDisplayName(hoveredTag, t) },
      )
    : t('tags.title');

  const showForkRow = caps.canFork && Boolean(onFork);
  const showTopGroup =
    Boolean(onMarkRead) || caps.canPin || caps.canSnooze || caps.canRename || showForkRow;
  const showTagStrip = caps.canTag && !tagsUnavailable && !caps.writesBlocked;
  const showShareRow = caps.canShare && !shareExplicitlyUnavailable;
  const showMoveRow = caps.canMoveProject;
  const showLifecycleGroup = caps.canArchive || caps.canUnarchive || caps.canDelete;

  const content = (
    <>
      <div
        ref={menuRef}
        role="menu"
        tabIndex={-1}
        aria-label={t('threadMenu.ariaLabel')}
        className="nara-ctx-menu"
        style={{
          left: coords.x,
          top: coords.y,
          visibility: positioned ? 'visible' : 'hidden',
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onKeyDown={handleMenuKeyDown}
      >
        {showTopGroup && (
          <>
            {onMarkRead && (
              <button
                type="button"
                role="menuitem"
                className="nara-ctx-item"
                disabled={caps.writesBlocked}
                onMouseEnter={() => scheduleSubmenuClose()}
                onClick={() => {
                  onClose();
                  onMarkRead(thread);
                }}
              >
                <span className="nara-ctx-icon">
                  <CheckCheck size={14} />
                </span>
                <span className="nara-ctx-label">{t('threadMenu.markRead')}</span>
              </button>
            )}

            {caps.canPin && (
              <button
                type="button"
                role="menuitem"
                className="nara-ctx-item"
                disabled={caps.writesBlocked}
                onMouseEnter={() => scheduleSubmenuClose()}
                onClick={() => {
                  onClose();
                  onTogglePin(thread);
                }}
              >
                <span className="nara-ctx-icon">
                  {thread.pinned ? <PinOff size={14} /> : <Pin size={14} />}
                </span>
                <span className="nara-ctx-label">
                  {thread.pinned ? t('threadMenu.unpin') : t('threadMenu.pin')}
                </span>
              </button>
            )}

            {caps.canSnooze && (
              <button
                ref={snoozeTriggerRef}
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={openSubmenu === 'snooze'}
                className={`nara-ctx-item ${openSubmenu === 'snooze' ? 'highlighted' : ''}`}
                disabled={caps.writesBlocked}
                onMouseEnter={() => activateSubmenu('snooze')}
                onMouseLeave={() => scheduleSubmenuClose()}
                onClick={() => activateSubmenu(openSubmenu === 'snooze' ? null : 'snooze', true)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    activateSubmenu('snooze', true);
                  }
                }}
              >
                <span className="nara-ctx-icon">
                  <Clock size={14} />
                </span>
                <span className="nara-ctx-label">{t('threadMenu.snooze.title')}</span>
                <ChevronRight size={13} className="nara-ctx-chevron" />
              </button>
            )}

            {caps.canRename && (
              <button
                type="button"
                role="menuitem"
                className="nara-ctx-item"
                disabled={caps.writesBlocked}
                onMouseEnter={() => scheduleSubmenuClose()}
                onClick={() => {
                  onClose();
                  onStartRename(thread);
                }}
              >
                <span className="nara-ctx-icon">
                  <Pencil size={14} />
                </span>
                <span className="nara-ctx-label">{t('threadMenu.rename.action')}</span>
              </button>
            )}

            {showForkRow && onFork && (
              <button
                type="button"
                role="menuitem"
                className="nara-ctx-item"
                disabled={caps.writesBlocked}
                onMouseEnter={() => scheduleSubmenuClose()}
                onClick={() => {
                  onClose();
                  onFork(thread);
                }}
              >
                <span className="nara-ctx-icon">
                  <Split size={14} />
                </span>
                <span className="nara-ctx-label">{t('threadMenu.fork')}</span>
              </button>
            )}
          </>
        )}

        {showTagStrip && (
          <>
            {showTopGroup && <div className="nara-ctx-divider" />}
            <div
              className="nara-ctx-tags"
              onMouseEnter={() => scheduleSubmenuClose()}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="nara-ctx-tags-header">{tagHeaderText}</div>
              <div className="nara-ctx-tags-row" role="group" aria-label={t('tags.title')}>
                {tags.slice(0, 7).map((tag) => {
                  const checked = selectedTags.some((s) => s.id === tag.id);
                  const name = resolveTagDisplayName(tag, t);
                  const isHovered = hoveredTagId === tag.id;
                  return (
                    <button
                      key={tag.id}
                      type="button"
                      className="nara-ctx-tag-btn"
                      disabled={tagsBusy}
                      aria-label={name}
                      aria-pressed={checked}
                      title={t(checked ? 'tags.removeLabel' : 'tags.addLabel', { name })}
                      onPointerEnter={() => setHoveredTagId(tag.id)}
                      onPointerLeave={() =>
                        setHoveredTagId((cur) => (cur === tag.id ? null : cur))
                      }
                      onFocus={() => setHoveredTagId(tag.id)}
                      onBlur={() => setHoveredTagId((cur) => (cur === tag.id ? null : cur))}
                      onClick={() => void toggleTagQuick(tag)}
                    >
                      <span
                        className={`nara-ctx-tag-ball ${tag.color === 'white' || tag.color === 'none' ? 'is-white' : ''}`}
                        style={{ backgroundColor: tagSwatchColor(tag.color) }}
                      >
                        {checked ? (
                          isHovered ? (
                            <X size={10} strokeWidth={2.8} />
                          ) : (
                            <Check size={10} strokeWidth={2.8} />
                          )
                        ) : (
                          <Plus size={10} strokeWidth={2.6} className="nara-ctx-tag-plus" />
                        )}
                      </span>
                    </button>
                  );
                })}
                <button
                  type="button"
                  className="nara-ctx-tag-btn"
                  aria-label={t('tags.more')}
                  title={t('tags.more')}
                  onClick={() => {
                    onClose();
                    onOpenTagManager(thread);
                  }}
                >
                  <span className="nara-ctx-tag-more">
                    <MoreHorizontal size={11} />
                  </span>
                </button>
              </div>
            </div>
          </>
        )}

        {(showTopGroup || showTagStrip) && <div className="nara-ctx-divider" />}

        {/* Link & Navigation group */}
        <button
          type="button"
          role="menuitem"
          className="nara-ctx-item"
          onMouseEnter={() => scheduleSubmenuClose()}
          onClick={() => {
            onClose();
            onCopyLink(thread);
          }}
        >
          <span className="nara-ctx-icon">
            <Link2 size={14} />
          </span>
          <span className="nara-ctx-label">{t('threadMenu.copyLink')}</span>
        </button>

        <button
          type="button"
          role="menuitem"
          className="nara-ctx-item"
          onMouseEnter={() => scheduleSubmenuClose()}
          onClick={() => {
            onClose();
            onOpenInNewTab(thread);
          }}
        >
          <span className="nara-ctx-icon">
            <ExternalLink size={14} />
          </span>
          <span className="nara-ctx-label">{t('threadMenu.openInNewTab')}</span>
        </button>

        {/* Share & Move to Project group */}
        {(showShareRow || showMoveRow) && (
          <>
            <div className="nara-ctx-divider" />
            {showShareRow &&
              (activeShareDetail ? (
                <button
                  ref={shareTriggerRef}
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={openSubmenu === 'share'}
                  className={`nara-ctx-item ${openSubmenu === 'share' ? 'highlighted' : ''}`}
                  disabled={caps.writesBlocked}
                  onMouseEnter={() => activateSubmenu('share')}
                  onMouseLeave={() => scheduleSubmenuClose()}
                  onClick={() => activateSubmenu(openSubmenu === 'share' ? null : 'share', true)}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      activateSubmenu('share', true);
                    }
                  }}
                >
                  <span className="nara-ctx-icon">
                    <Users size={14} />
                  </span>
                  <span className="nara-ctx-label">{t('threadMenu.share.manage')}</span>
                  <ChevronRight size={13} className="nara-ctx-chevron" />
                </button>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  className="nara-ctx-item"
                  disabled={caps.writesBlocked}
                  onMouseEnter={() => scheduleSubmenuClose()}
                  onClick={() => {
                    onClose();
                    onOpenShareModal(thread, sharingState);
                  }}
                >
                  <span className="nara-ctx-icon">
                    <Users size={14} />
                  </span>
                  <span className="nara-ctx-label">{t('threadMenu.share.action')}</span>
                </button>
              ))}

            {showMoveRow && (
              <button
                ref={moveTriggerRef}
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={openSubmenu === 'move'}
                className={`nara-ctx-item ${openSubmenu === 'move' ? 'highlighted' : ''}`}
                disabled={caps.writesBlocked}
                onMouseEnter={() => activateSubmenu('move')}
                onMouseLeave={() => scheduleSubmenuClose()}
                onClick={() => activateSubmenu(openSubmenu === 'move' ? null : 'move', true)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    activateSubmenu('move', true);
                  }
                }}
              >
                <span className="nara-ctx-icon">
                  <FolderInput size={14} />
                </span>
                <span className="nara-ctx-label">{t('threadMenu.move.action')}</span>
                <ChevronRight size={13} className="nara-ctx-chevron" />
              </button>
            )}
          </>
        )}

        {/* Lifecycle Footer group */}
        {showLifecycleGroup && (
          <>
            <div className="nara-ctx-divider" />
            {caps.canUnarchive && (
              <button
                type="button"
                role="menuitem"
                className="nara-ctx-item"
                disabled={caps.writesBlocked}
                onMouseEnter={() => scheduleSubmenuClose()}
                onClick={() => {
                  onClose();
                  onArchiveToggle(thread, preflightRef.current);
                }}
              >
                <span className="nara-ctx-icon">
                  <ArchiveRestore size={14} />
                </span>
                <span className="nara-ctx-label">{t('threadMenu.unarchive')}</span>
              </button>
            )}
            {caps.canArchive && (
              <button
                type="button"
                role="menuitem"
                className="nara-ctx-item"
                disabled={caps.writesBlocked || thread.running}
                title={thread.running ? t('threadMenu.archiveRunningBlocked') : undefined}
                onMouseEnter={() => scheduleSubmenuClose()}
                onClick={() => {
                  onClose();
                  onArchiveToggle(thread, preflightRef.current);
                }}
              >
                <span className="nara-ctx-icon">
                  <Archive size={14} />
                </span>
                <span className="nara-ctx-label">{t('threadMenu.archive')}</span>
              </button>
            )}
            {caps.canDelete && (
              <button
                type="button"
                role="menuitem"
                className="nara-ctx-item danger"
                disabled={caps.writesBlocked}
                onMouseEnter={() => scheduleSubmenuClose()}
                onClick={() => {
                  onClose();
                  onRequestDelete(thread, preflightRef.current);
                }}
              >
                <span className="nara-ctx-icon">
                  <Trash2 size={14} />
                </span>
                <span className="nara-ctx-label">{t('threadMenu.delete')}</span>
              </button>
            )}
          </>
        )}
      </div>

      {/* Flyout Submenus */}
      {openSubmenu === 'snooze' && (
        <div
          ref={submenuRef}
          role="menu"
          tabIndex={-1}
          aria-label={t('threadMenu.snooze.title')}
          className="nara-ctx-menu nara-ctx-submenu"
          style={{
            left: submenuCoords?.x ?? coords.x + 216,
            top: submenuCoords?.y ?? coords.y,
            visibility: submenuCoords ? 'visible' : 'hidden',
          }}
          onMouseEnter={() => cancelPendingSubmenuClose()}
          onMouseLeave={() => scheduleSubmenuClose()}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onKeyDown={handleMenuKeyDown}
        >
          {caps.isSnoozed && (
            <>
              <button
                type="button"
                role="menuitem"
                className="nara-ctx-item"
                onClick={() => {
                  onClose();
                  onSnooze(thread, null);
                }}
              >
                <span className="nara-ctx-icon">
                  <Bell size={14} />
                </span>
                <span className="nara-ctx-label">{t('threadMenu.snooze.wake')}</span>
              </button>
              <div className="nara-ctx-divider" />
            </>
          )}
          {snoozePresets.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="menuitem"
              className="nara-ctx-item"
              onClick={() => {
                onClose();
                onSnooze(thread, opt.until.toISOString());
              }}
            >
              <span className="nara-ctx-label">{t(SNOOZE_OPTION_LABEL_KEYS[opt.id])}</span>
              <time dateTime={opt.until.toISOString()} className="nara-ctx-meta">
                {formatTaskSnoozeTime(opt, menuNow, locale)}
              </time>
            </button>
          ))}
          <button
            type="button"
            role="menuitem"
            className="nara-ctx-item"
            onClick={() => {
              onClose();
              onSnooze(thread, INDEFINITE_SNOOZE_UNTIL);
            }}
          >
            <span className="nara-ctx-label">{t('threadMenu.snooze.indefinite')}</span>
          </button>
          <div className="nara-ctx-divider" />
          <button
            type="button"
            role="menuitem"
            className="nara-ctx-item"
            onClick={() => {
              onClose();
              onOpenCustomSnooze(thread);
            }}
          >
            <span className="nara-ctx-label">{t('threadMenu.snooze.custom')}</span>
          </button>
        </div>
      )}

      {openSubmenu === 'share' && activeShareDetail && (
        <div
          ref={submenuRef}
          role="menu"
          tabIndex={-1}
          aria-label={t('threadMenu.share.manage')}
          className="nara-ctx-menu nara-ctx-submenu"
          style={{
            left: submenuCoords?.x ?? coords.x + 216,
            top: submenuCoords?.y ?? coords.y,
            visibility: submenuCoords ? 'visible' : 'hidden',
          }}
          onMouseEnter={() => cancelPendingSubmenuClose()}
          onMouseLeave={() => scheduleSubmenuClose()}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onKeyDown={handleMenuKeyDown}
        >
          <button
            type="button"
            role="menuitem"
            className="nara-ctx-item"
            onClick={() => {
              onClose();
              onCopyShareInvite(thread, activeShareDetail.sharedTaskId, activeShareDetail.title);
            }}
          >
            <span className="nara-ctx-icon">
              <Copy size={14} />
            </span>
            <span className="nara-ctx-label">{t('threadMenu.share.copyInvite')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="nara-ctx-item"
            onClick={() => {
              onClose();
              onOpenShareModal(thread, sharingState);
            }}
          >
            <span className="nara-ctx-icon">
              <Users size={14} />
            </span>
            <span className="nara-ctx-label">{t('threadMenu.share.manageMembers')}</span>
          </button>
          <div className="nara-ctx-divider" />
          <button
            type="button"
            role="menuitem"
            className="nara-ctx-item danger"
            onClick={() => {
              onClose();
              onRequestStopSharing(thread, sharingState);
            }}
          >
            <span className="nara-ctx-icon">
              <X size={14} />
            </span>
            <span className="nara-ctx-label">{t('threadMenu.share.stopSharing')}</span>
          </button>
        </div>
      )}

      {openSubmenu === 'move' && (
        <div
          ref={submenuRef}
          role="menu"
          tabIndex={-1}
          aria-label={t('threadMenu.move.action')}
          className="nara-ctx-menu nara-ctx-submenu nara-ctx-submenu-projects"
          style={{
            left: submenuCoords?.x ?? coords.x + 216,
            top: submenuCoords?.y ?? coords.y,
            visibility: submenuCoords ? 'visible' : 'hidden',
          }}
          onMouseEnter={() => cancelPendingSubmenuClose()}
          onMouseLeave={() => scheduleSubmenuClose()}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onKeyDown={handleMenuKeyDown}
        >
          <div className="nara-ctx-section-label">
            {t('threadMenu.move.projectsOn', { device: thread.executorName })}
          </div>
          {projectsLoading ? (
            <div className="nara-ctx-status-row">
              <span className="nara-spin" aria-hidden="true">
                <Loader2 size={13} />
              </span>
              <span>{t('threadMenu.move.loading')}</span>
            </div>
          ) : projectsError ? (
            <button
              type="button"
              role="menuitem"
              className="nara-ctx-item"
              onClick={() => {
                setProjects(null);
                setProjectsError(false);
                setProjectsRetrySeq((seq) => seq + 1);
              }}
            >
              <span className="nara-ctx-label">{t('newThread.retry')}</span>
            </button>
          ) : projects && projects.length > 0 ? (
            <div className="nara-ctx-scroll">
              {projects.map((proj) => {
                const isCurrent =
                  !isDialogue && normalizeProjectComparePath(proj.path) === currentProjectNorm;
                return (
                  <button
                    key={proj.path}
                    type="button"
                    role="menuitem"
                    disabled={isCurrent}
                    className="nara-ctx-item nara-ctx-project-item"
                    title={proj.path}
                    onClick={() => {
                      onClose();
                      onMoveToProject(thread, proj.path, proj.name);
                    }}
                  >
                    <span className="nara-ctx-icon">
                      {isCurrent ? <Check size={14} /> : <FolderClosed size={14} />}
                    </span>
                    <span className="nara-ctx-project-text">
                      <span className="nara-ctx-project-name">{proj.name}</span>
                      <span className="nara-ctx-project-path">{proj.path}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="nara-ctx-status-row">{t('threadMenu.move.empty')}</div>
          )}

          {!isDialogue && (
            <>
              <div className="nara-ctx-divider" />
              <button
                type="button"
                role="menuitem"
                className="nara-ctx-item"
                onClick={() => {
                  onClose();
                  onMoveToProject(thread, null);
                }}
              >
                <span className="nara-ctx-icon">
                  <MessageCircle size={14} />
                </span>
                <span className="nara-ctx-label">{t('threadMenu.move.toChat')}</span>
              </button>
            </>
          )}
        </div>
      )}
    </>
  );

  return createPortal(content, document.body);
}
