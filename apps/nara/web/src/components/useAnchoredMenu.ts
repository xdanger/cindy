import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { computeContextMenuPosition, type Point } from '../threadContextMenuModel';
import { useDismissableLayer } from './useDismissableLayer';

export function useAnchoredMenu(align: 'left' | 'right') {
  const [menuOpen, setMenuOpen] = useState(false);
  const [coords, setCoords] = useState<Point | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!menuOpen) {
      setCoords(null);
      return;
    }
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    const tRect = trigger.getBoundingClientRect();
    const mRect = menu.getBoundingClientRect();
    const anchorX = align === 'right' ? tRect.right - mRect.width : tRect.left;
    const belowY = tRect.bottom + 4;
    const fitsBelow = belowY + mRect.height + 8 <= window.innerHeight;
    const anchorY = fitsBelow ? belowY : Math.max(8, tRect.top - mRect.height - 4);
    setCoords(
      computeContextMenuPosition(
        { x: anchorX, y: anchorY },
        { width: mRect.width, height: mRect.height },
        { width: window.innerWidth, height: window.innerHeight },
        8,
      ),
    );
  }, [menuOpen, align]);

  useDismissableLayer({
    enabled: menuOpen,
    refs: [menuRef, triggerRef],
    pointerCapture: true,
    onPointerDownOutside: () => setMenuOpen(false),
    onEscapeKeyDown: () => {
      setMenuOpen(false);
      triggerRef.current?.focus();
    },
  });

  useEffect(() => {
    if (!menuOpen) return;
    const onClose = () => setMenuOpen(false);
    const onScroll = (event: Event) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onClose);
    window.addEventListener('blur', onClose);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('blur', onClose);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen || !coords) return;
    menuRef.current
      ?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
      ?.focus();
  }, [menuOpen, coords]);

  const menuStyle: CSSProperties = {
    left: coords?.x ?? 0,
    top: coords?.y ?? 0,
    visibility: coords ? 'visible' : 'hidden',
  };

  return { menuOpen, setMenuOpen, triggerRef, menuRef, menuStyle };
}
