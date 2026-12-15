import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import { isImeComposing } from './ime';
import { isPlainLeftClick } from './components/NaraLink';
import { formatNaraUrl } from './router';
import type { UnifiedThread } from './types';

export function threadRowHref(
  thread: Pick<UnifiedThread, 'id' | 'status'>,
  view: {
    buddyId?: string;
    workerId?: string;
    tabId?: string;
    statusMode?: 'active' | 'archived';
  } = {},
): string {
  return formatNaraUrl(
    view.buddyId
      ? {
          kind: 'buddy',
          buddyId: view.buddyId,
          threadId: thread.id,
          ...(view.tabId ? { tabId: view.tabId } : {}),
        }
      : {
          kind: 'threads',
          statusMode: thread.status === 'archived' ? 'archived' : (view.statusMode ?? 'active'),
          threadId: thread.id,
          ...(view.tabId ? { tabId: view.tabId } : {}),
          ...(view.workerId ? { workerId: view.workerId } : {}),
        },
    typeof window === 'undefined' ? '' : window.location.search,
  );
}

function isUnmodifiedKey(e: ReactKeyboardEvent<HTMLElement>, keys: readonly string[]): boolean {
  return (
    keys.includes(e.key) &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.altKey &&
    !e.shiftKey &&
    !isImeComposing(e)
  );
}

export function threadRowLinkProps(href: string | null, select: () => void) {
  if (href === null) {
    return {
      role: 'button',
      tabIndex: 0,
      onClick: (e: ReactMouseEvent<HTMLElement>) => {
        e.preventDefault();
        select();
      },
      onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => {
        if (!isUnmodifiedKey(e, ['Enter', ' '])) return;
        e.preventDefault();
        select();
      },
    };
  }
  return {
    href,
    onClick: (e: ReactMouseEvent<HTMLElement>) => {
      if (!isPlainLeftClick(e)) return;
      e.preventDefault();
      select();
    },
    onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => {
      if (!isUnmodifiedKey(e, [' '])) return;
      e.preventDefault();
      select();
    },
  };
}
