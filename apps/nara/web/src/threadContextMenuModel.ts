import { taskTagNameKey, type TaskTag } from '@cindy/maker-shared';
import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import type { MessageKey } from './i18n';
import { formatNaraUrl } from './router';
import { isThreadEligibleForMarkUnread } from './threadMarkRead';
import type { UnifiedThread, WorktreeRemovalPreflight } from './types';

export interface MenuRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

/**
 * Clamps a fixed-position context menu so it stays fully inside the viewport.
 */
export function computeContextMenuPosition(
  anchor: Point,
  menuSize: Size,
  viewport: ViewportSize,
  margin = 8,
): Point {
  const maxX = Math.max(margin, viewport.width - menuSize.width - margin);
  const maxY = Math.max(margin, viewport.height - menuSize.height - margin);
  const x = Math.min(Math.max(margin, anchor.x), maxX);
  const y = Math.min(Math.max(margin, anchor.y), maxY);
  return { x, y };
}

/**
 * Places a flyout submenu beside its trigger row, flipping to the left edge
 * when there is insufficient room on the right and clamping vertically.
 */
export function computeSubmenuPosition(
  triggerRect: MenuRect,
  submenuSize: Size,
  viewport: ViewportSize,
  gap = 4,
  margin = 8,
): Point {
  const rightCandidate = triggerRect.right + gap;
  const fitsRight = rightCandidate + submenuSize.width + margin <= viewport.width;
  const leftCandidate = triggerRect.left - submenuSize.width - gap;
  const x = fitsRight
    ? rightCandidate
    : leftCandidate >= margin
      ? leftCandidate
      : Math.max(margin, viewport.width - submenuSize.width - margin);
  const maxY = Math.max(margin, viewport.height - submenuSize.height - margin);
  const y = Math.min(Math.max(margin, triggerRect.top - 4), maxY);
  return { x, y };
}

export function buildThreadShareUrl(
  thread: Pick<UnifiedThread, 'id' | 'status'>,
  origin: string,
  buddyId?: string | null,
): string {
  const path = buddyId
    ? formatNaraUrl({ kind: 'buddy', buddyId, threadId: thread.id })
    : formatNaraUrl({
        kind: 'threads',
        statusMode: thread.status,
        threadId: thread.id,
      });
  const base = origin.replace(/\/+$/, '');
  return `${base}${path}`;
}

export function resolveContextMenuAnchor(event: {
  clientX: number;
  clientY: number;
  currentTarget: { getBoundingClientRect(): MenuRect };
}): Point {
  if (event.clientX === 0 && event.clientY === 0) {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: Math.round(rect.left + Math.min(rect.width * 0.5, 120)),
      y: Math.round(rect.bottom - 4),
    };
  }
  return { x: event.clientX, y: event.clientY };
}

export function buildMessageShareUrl(
  thread: Pick<UnifiedThread, 'id' | 'status'>,
  messageClientId: string,
  origin: string,
  buddyId?: string | null,
): string {
  return `${buildThreadShareUrl(thread, origin, buddyId)}#msg=${encodeURIComponent(messageClientId)}`;
}

export interface ThreadMenuCapabilities {
  writesBlocked: boolean;
  canMarkUnread: boolean;
  canPin: boolean;
  canSnooze: boolean;
  canRename: boolean;
  canFork: boolean;
  canAutomate: boolean;
  canTag: boolean;
  canShare: boolean;
  canMoveProject: boolean;
  canArchive: boolean;
  canUnarchive: boolean;
  canDelete: boolean;
  isSnoozed: boolean;
}

export function resolveThreadMenuCapabilities(
  thread: UnifiedThread,
  opts: { isMainBuddyThread?: boolean; nowMs?: number } = {},
): ThreadMenuCapabilities {
  const archived = thread.status === 'archived';
  const isBuddy = Boolean(thread.isBuddyThread);
  const isMainBuddy = Boolean(opts.isMainBuddyThread);
  const nowMs = opts.nowMs ?? Date.now();
  const snoozedUntilMs = taskSnoozeUntil({
    snoozedUntil: thread.snoozedUntil,
    snoozedAt: thread.snoozedAt,
    userSendAt: thread.userSendAt,
  });
  const isSnoozed = snoozedUntilMs > nowMs;

  return {
    writesBlocked: !thread.executorOnline,
    canMarkUnread: isThreadEligibleForMarkUnread(thread),
    canPin: !isMainBuddy && (!archived || thread.pinned),
    canSnooze: !archived && !isBuddy,
    canRename: !isMainBuddy,
    canFork: !isBuddy && !isMainBuddy && !thread.remoteHostId,
    canAutomate:
      !archived &&
      !isBuddy &&
      !isMainBuddy &&
      thread.source !== 'review' &&
      thread.orcaRole !== 'worker',
    canTag: !isBuddy,
    canShare: !archived && !isBuddy,
    canMoveProject:
      !archived &&
      !isBuddy &&
      !thread.remoteHostId &&
      !thread.taskMove &&
      thread.source !== 'review' &&
      thread.orcaRole !== 'worker',
    canArchive: !archived && !isMainBuddy,
    canUnarchive: archived && !isMainBuddy,
    canDelete: !isMainBuddy,
    isSnoozed,
  };
}

export function isDirtyWorktreePreflight(preflight: WorktreeRemovalPreflight): boolean {
  return (
    preflight === 'dirty' ||
    preflight === 'dirty-discardable' ||
    preflight === 'git-operation' ||
    preflight === 'git-operation-discardable' ||
    preflight === 'unmerged' ||
    preflight === 'unmerged-discardable'
  );
}

export function isGitOperationWorktreePreflight(preflight: WorktreeRemovalPreflight): boolean {
  return preflight === 'git-operation' || preflight === 'git-operation-discardable';
}

export function isUnmergedWorktreePreflight(preflight: WorktreeRemovalPreflight): boolean {
  return preflight === 'unmerged' || preflight === 'unmerged-discardable';
}

export function isUnverifiedWorktreePreflight(preflight: WorktreeRemovalPreflight): boolean {
  return preflight === 'timed-out' || preflight === 'unknown';
}

export function archivesWithoutWorktreeNotice(preflight: WorktreeRemovalPreflight): boolean {
  return preflight === 'clean' || preflight === 'timed-out';
}

export function canDiscardWorktreePreflight(preflight: WorktreeRemovalPreflight): boolean {
  return (
    preflight === 'dirty-discardable' ||
    preflight === 'git-operation-discardable' ||
    preflight === 'unmerged-discardable'
  );
}

export function archiveWorktreeWarningKey(preflight: WorktreeRemovalPreflight): MessageKey | null {
  if (archivesWithoutWorktreeNotice(preflight)) return null;
  if (isUnverifiedWorktreePreflight(preflight)) return 'threadMenu.worktree.unknownWarning';
  if (isUnmergedWorktreePreflight(preflight)) return 'threadMenu.worktree.unmergedWarning';
  if (isGitOperationWorktreePreflight(preflight)) return 'threadMenu.worktree.gitOperationWarning';
  return 'threadMenu.worktree.dirtyWarning';
}

export function deleteWorktreeWarningKey(preflight: WorktreeRemovalPreflight): MessageKey | null {
  if (preflight === 'clean') return null;
  if (isUnverifiedWorktreePreflight(preflight)) return 'threadMenu.worktree.deleteUnknownWarning';
  if (isUnmergedWorktreePreflight(preflight)) return 'threadMenu.worktree.unmergedWarning';
  if (isGitOperationWorktreePreflight(preflight)) return 'threadMenu.worktree.gitOperationWarning';
  return 'threadMenu.worktree.dirtyWarning';
}

export function normalizeProjectComparePath(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.replace(/\\/g, '/').replace(/\/+$/, '') || trimmed;
}

const DESKTOP_TAG_KEY_MAP: Record<string, MessageKey> = {
  'taskTags.presetImportant': 'tags.preset.important',
  'taskTags.presetFollowUp': 'tags.preset.followUp',
  'taskTags.presetWork': 'tags.preset.work',
  'taskTags.presetLife': 'tags.preset.life',
  'taskTags.presetIdeas': 'tags.preset.ideas',
  'taskTags.presetReference': 'tags.preset.reference',
  'taskTags.red': 'tags.color.red',
  'taskTags.orange': 'tags.color.orange',
  'taskTags.yellow': 'tags.color.yellow',
  'taskTags.green': 'tags.color.green',
  'taskTags.blue': 'tags.color.blue',
  'taskTags.purple': 'tags.color.purple',
  'taskTags.gray': 'tags.color.gray',
  'taskTags.pink': 'tags.color.pink',
  'taskTags.coral': 'tags.color.coral',
  'taskTags.teal': 'tags.color.teal',
  'taskTags.indigo': 'tags.color.indigo',
  'taskTags.white': 'tags.color.white',
};

export function resolveTagDisplayName(
  tag: TaskTag,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
): string {
  const key = taskTagNameKey(tag);
  const mapped = key ? DESKTOP_TAG_KEY_MAP[key] : undefined;
  return mapped ? t(mapped) : tag.name;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback.
    }
  }
  if (typeof document === 'undefined') return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', 'true');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  document.body.appendChild(textarea);
  textarea.select();
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    textarea.remove();
  }
  return copied;
}

/** Copies formatted content, with `text` for targets that only take plain text. */
export async function copyRichTextToClipboard(html: string, text: string): Promise<boolean> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard?.write &&
    typeof ClipboardItem !== 'undefined'
  ) {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([text], { type: 'text/plain' }),
        }),
      ]);
      return true;
    } catch {
      // Fall through to the copy-event fallback.
    }
  }
  if (typeof document === 'undefined') return false;
  let copied = false;
  const onCopy = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.clipboardData.setData('text/html', html);
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
    copied = true;
  };
  document.addEventListener('copy', onCopy, true);
  try {
    document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    document.removeEventListener('copy', onCopy, true);
  }
  return copied;
}
