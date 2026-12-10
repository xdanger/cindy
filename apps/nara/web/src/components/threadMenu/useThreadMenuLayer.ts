import {
  useEffect,
  useLayoutEffect,
  useRef,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { SharedTaskHostState } from '@cindy/device-link';
import {
  computeContextMenuPosition,
  computeSubmenuPosition,
  type Point,
} from '../../threadContextMenuModel';
import type { RunnerProjectOption } from '../../types';
import { useDismissableLayer } from '../useDismissableLayer';
import type { OpenSubmenu } from './ThreadMenuSubmenus';

interface UseThreadMenuLayerParams {
  threadId: string;
  position: Point;
  tagsLength: number;
  tagsUnavailable: boolean;
  sharingState: SharedTaskHostState | null;
  projects: RunnerProjectOption[] | null;
  projectsLoading: boolean;
  projectsError: boolean;
  menuRef: RefObject<HTMLDivElement | null>;
  submenuRef: RefObject<HTMLDivElement | null>;
  snoozeTriggerRef: RefObject<HTMLButtonElement | null>;
  shareTriggerRef: RefObject<HTMLButtonElement | null>;
  moveTriggerRef: RefObject<HTMLButtonElement | null>;
  didInitialFocusRef: RefObject<boolean>;
  focusSubmenuPendingRef: RefObject<boolean>;
  coords: Point;
  setCoords: Dispatch<SetStateAction<Point>>;
  positioned: boolean;
  setPositioned: Dispatch<SetStateAction<boolean>>;
  openSubmenu: OpenSubmenu;
  setOpenSubmenu: Dispatch<SetStateAction<OpenSubmenu>>;
  submenuCoords: Point | null;
  setSubmenuCoords: Dispatch<SetStateAction<Point | null>>;
  onClose: () => void;
}

export function useThreadMenuLayer({
  threadId,
  position,
  tagsLength,
  tagsUnavailable,
  sharingState,
  projects,
  projectsLoading,
  projectsError,
  menuRef,
  submenuRef,
  snoozeTriggerRef,
  shareTriggerRef,
  moveTriggerRef,
  didInitialFocusRef,
  focusSubmenuPendingRef,
  coords,
  setCoords,
  positioned,
  setPositioned,
  openSubmenu,
  setOpenSubmenu,
  submenuCoords,
  setSubmenuCoords,
  onClose,
}: UseThreadMenuLayerParams) {
  const closeSubmenuTimerRef = useRef<number | null>(null);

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
  }, [threadId, position, tagsLength, tagsUnavailable, sharingState]);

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
  }, [positioned, threadId]);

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

  useDismissableLayer({
    refs: [menuRef, submenuRef],
    pointerCapture: true,
    onPointerDownOutside: (e) => {
      if (e.button === 2 && e.target instanceof Element && e.target.closest('.nara-thread-row')) {
        return;
      }
      onClose();
    },
    onEscapeKeyDown: () => {
      if (openSubmenu) {
        const trigger = getSubmenuTrigger(openSubmenu);
        setOpenSubmenu(null);
        trigger?.focus();
      } else {
        onClose();
      }
    },
  });

  useEffect(() => {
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

    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onBlurOrResize);
    window.addEventListener('blur', onBlurOrResize);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onBlurOrResize);
      window.removeEventListener('blur', onBlurOrResize);
    };
  }, [onClose]);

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
    const items = [
      ...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
    ];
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

  return {
    cancelPendingSubmenuClose,
    scheduleSubmenuClose,
    activateSubmenu,
    handleMenuKeyDown,
  };
}
