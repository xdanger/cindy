import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { isImeComposing } from './components/ComposerPickers';
import { isEditableEventTarget } from './shortcuts';

export type ThreadListNavAction = 'next' | 'prev' | 'first' | 'last';

export const THREAD_LIST_ROW_SELECTOR = 'button.nara-thread-row:not(:disabled)';

export function resolveThreadListNavAction(
  event: Pick<
    ReactKeyboardEvent<HTMLElement>,
    'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'defaultPrevented'
  > & {
    isComposing?: boolean;
    keyCode?: number;
    nativeEvent?: { isComposing?: boolean; keyCode?: number };
  },
): ThreadListNavAction | null {
  if (event.defaultPrevented || isImeComposing(event)) return null;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null;
  if (event.key === 'ArrowDown' || event.key.toLowerCase() === 'j') return 'next';
  if (event.key === 'ArrowUp' || event.key.toLowerCase() === 'k') return 'prev';
  if (event.key === 'Home') return 'first';
  if (event.key === 'End') return 'last';
  return null;
}

function focusThreadRow(row: HTMLButtonElement): HTMLButtonElement {
  row.focus();
  row.scrollIntoView?.({ block: 'nearest' });
  return row;
}

export function focusFirstThreadListRow(container: HTMLElement | null): HTMLButtonElement | null {
  const first = container?.querySelector<HTMLButtonElement>(THREAD_LIST_ROW_SELECTOR) ?? null;
  return first ? focusThreadRow(first) : null;
}

export interface ThreadListKeyDownOptions {
  /** Called on unmodified Escape when focus is on a non-editable list item (e.g. to clear/close active search). */
  onEscape?: () => void;
}

/**
 * Handles ArrowUp / ArrowDown / j / k / Home / End focus movement inside a sidebar thread list.
 * Only moves focus (Enter / Space activates the focused button natively) and stays out of the way
 * when focus is inside an editable control such as inline thread rename.
 */
export function handleThreadListKeyDown(
  e: ReactKeyboardEvent<HTMLElement>,
  options?: ThreadListKeyDownOptions,
): boolean {
  if (isEditableEventTarget(e.target) || isEditableEventTarget(document.activeElement)) {
    return false;
  }
  if (e.defaultPrevented || isImeComposing(e)) return false;

  if (
    e.key === 'Escape' &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.altKey &&
    !e.shiftKey &&
    options?.onEscape
  ) {
    e.preventDefault();
    e.stopPropagation();
    options.onEscape();
    return true;
  }

  const action = resolveThreadListNavAction(e);
  if (!action) return false;

  const container = e.currentTarget;
  const rows = [...container.querySelectorAll<HTMLButtonElement>(THREAD_LIST_ROW_SELECTOR)];
  if (rows.length === 0) return false;

  const targetEl =
    e.target instanceof Element
      ? e.target
      : document.activeElement instanceof Element && container.contains(document.activeElement)
        ? document.activeElement
        : null;

  const currentRow = targetEl?.closest<HTMLButtonElement>('button.nara-thread-row') ?? null;
  const currentIndex = currentRow ? rows.indexOf(currentRow) : -1;

  let nextRow: HTMLButtonElement | null = null;
  if (currentIndex !== -1) {
    if (action === 'next') {
      nextRow = rows[Math.min(currentIndex + 1, rows.length - 1)]!;
    } else if (action === 'prev') {
      nextRow = rows[Math.max(currentIndex - 1, 0)]!;
    } else if (action === 'first') {
      nextRow = rows[0]!;
    } else {
      nextRow = rows[rows.length - 1]!;
    }
  } else if (targetEl && targetEl !== container) {
    // Focus is on a non-row control inside the list (for example, a group header toggle).
    if (action === 'first') {
      nextRow = rows[0]!;
    } else if (action === 'last') {
      nextRow = rows[rows.length - 1]!;
    } else if (action === 'next') {
      nextRow =
        rows.find(
          (row) => (targetEl.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        ) ?? null;
    } else {
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if ((targetEl.compareDocumentPosition(rows[i]!) & Node.DOCUMENT_POSITION_PRECEDING) !== 0) {
          nextRow = rows[i]!;
          break;
        }
      }
    }
  } else {
    nextRow = action === 'prev' || action === 'last' ? rows[rows.length - 1]! : rows[0]!;
  }

  if (!nextRow) return false;
  e.preventDefault();
  focusThreadRow(nextRow);
  return true;
}
