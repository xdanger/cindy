import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { isImeComposing } from '../../ime';
import { taskSelection, useTaskSelection } from '../../taskOps/taskSelection';
import type { UnifiedThread } from '../../types';

interface RowLinkHandlers {
  onClick: (event: ReactMouseEvent<HTMLElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
}

export function useSidebarTaskSelection({
  listed,
  isSelectable,
  enabled,
  resetKey,
}: {
  listed: readonly UnifiedThread[];
  isSelectable: (thread: UnifiedThread) => boolean;
  enabled: boolean;
  resetKey: string;
}) {
  const state = useTaskSelection();
  const active = enabled && state !== null;
  const selectable = useMemo(() => listed.filter(isSelectable), [listed, isSelectable]);
  const orderRef = useRef<string[]>([]);
  orderRef.current = selectable.map((thread) => thread.id);
  const selected = useMemo(
    () => (active ? selectable.filter((thread) => state.ids.has(thread.id)) : []),
    [active, selectable, state],
  );

  useEffect(() => () => taskSelection.stop(), [resetKey]);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (document.querySelector('[aria-modal="true"], .nara-ctx-menu')) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || target.matches('input, textarea, select'))
      ) {
        return;
      }
      event.preventDefault();
      taskSelection.stop();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active]);

  const wrapRow = useCallback(
    <T extends RowLinkHandlers>(thread: UnifiedThread, link: T): T => {
      if (!enabled) return link;
      const canSelect = isSelectable(thread);
      const choose = (range: boolean) => {
        if (!canSelect) return;
        if (range) taskSelection.extendTo(thread.id, orderRef.current);
        else taskSelection.toggle(thread.id);
      };
      return {
        ...link,
        onClick: (event: ReactMouseEvent<HTMLElement>) => {
          if (!active && !event.shiftKey) {
            link.onClick(event);
            return;
          }
          event.preventDefault();
          choose(event.shiftKey);
        },
        onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
          const pressed = event.key === ' ' || event.key === 'Enter';
          if (!active || !pressed || isImeComposing(event)) {
            link.onKeyDown(event);
            return;
          }
          event.preventDefault();
          choose(event.shiftKey);
        },
      };
    },
    [active, enabled, isSelectable],
  );

  const toggleAll = useCallback(() => {
    const everything = orderRef.current;
    const current = taskSelection.read()?.ids;
    const full = everything.length > 0 && everything.every((id) => current?.has(id));
    taskSelection.replace(full ? [] : everything);
  }, []);

  return {
    active,
    selected,
    selectableCount: selectable.length,
    has: (id: string) => active && state.ids.has(id),
    wrapRow,
    toggleAll,
  };
}
