import {
  useEffect,
  useId,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { X } from 'lucide-react';
import { isImeComposing } from './ComposerPickers';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface OverlayPanelNavItem<T extends string = string> {
  id: T;
  label: string;
  icon: ReactNode;
  badge?: ReactNode;
  badgeVariant?: 'default' | 'err';
  title?: string;
}

export interface OverlayPanelModalProps<T extends string = string> {
  title: string;
  titleIcon?: ReactNode;
  navAriaLabel: string;
  /** Leave empty for a single-page panel: it has no section list, only a title and its content. */
  items: readonly OverlayPanelNavItem<T>[];
  activeId: T;
  activeTitle: string;
  headerMeta?: ReactNode;
  sidebarFooter?: ReactNode;
  closeLabel: string;
  testId?: string;
  onSelect: (id: T) => void;
  onClose: () => void;
  children: ReactNode;
}

/**
 * Computes the next tab index for keyboard arrow/Home/End navigation within the overlay nav list.
 */
export function resolveNextOverlayTabIndex(
  currentIndex: number,
  count: number,
  key: string,
): number | null {
  if (count <= 0) return null;
  if (key === 'ArrowDown' || key === 'ArrowRight') {
    return (currentIndex + 1) % count;
  }
  if (key === 'ArrowUp' || key === 'ArrowLeft') {
    return (currentIndex - 1 + count) % count;
  }
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

function getVisibleFocusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
    (el) => el.tabIndex >= 0 && (el.offsetParent !== null || el === document.activeElement),
  );
}

export function OverlayPanelModal<T extends string = string>({
  title,
  titleIcon,
  navAriaLabel,
  items,
  activeId,
  activeTitle,
  headerMeta,
  sidebarFooter,
  closeLabel,
  testId,
  onSelect,
  onClose,
  children,
}: OverlayPanelModalProps<T>) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const backdropPointerDownRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Move focus into the floating panel on mount, trap Tab, close on unhandled Escape,
  // and restore previous focus cleanly on unmount.
  useEffect(() => {
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const raf = window.requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (!panel) return;
      if (!panel.contains(document.activeElement)) {
        panel.focus({ preventScroll: true });
      }
    });

    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeComposing(e)) return;
      if (e.key === 'Tab' && panelRef.current) {
        const focusables = getVisibleFocusables(panelRef.current);
        if (focusables.length === 0) {
          e.preventDefault();
          panelRef.current.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        if (e.shiftKey) {
          if (
            !active ||
            active === panelRef.current ||
            active === first ||
            !panelRef.current.contains(active)
          ) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !panelRef.current.contains(active)) {
          e.preventDefault();
          first.focus();
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };

    const onWindowFocusIn = () => {
      const panel = panelRef.current;
      if (!panel) return;
      const active = document.activeElement;
      if (active && active !== document.body && !panel.contains(active)) {
        panel.focus({ preventScroll: true });
      }
    };

    window.addEventListener('keydown', onWindowKeyDown);
    window.addEventListener('focusin', onWindowFocusIn);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onWindowKeyDown);
      window.removeEventListener('focusin', onWindowFocusIn);
      const prev = prevFocusRef.current;
      const isPrevVisible =
        Boolean(prev && prev.isConnected) &&
        prev!.closest('[aria-hidden="true"], [inert]') === null &&
        prev!.offsetParent !== null;
      if (isPrevVisible) {
        prev!.focus();
      } else {
        const fallback = [
          ...document.querySelectorAll<HTMLElement>(
            '.nara-sidebar-toggle-btn, .nara-sidebar button, .nara-rail button',
          ),
        ].find(
          (el) => el.closest('[aria-hidden="true"], [inert]') === null && el.offsetParent !== null,
        );
        fallback?.focus();
      }
    };
  }, []);

  // Scroll the content pane back to the top, keep the active horizontal tab visible on switch,
  // and recover focus if an unmounted control inside the previous tab held focus.
  useEffect(() => {
    bodyScrollRef.current?.scrollTo({ top: 0 });
    const panel = panelRef.current;
    if (!panel) return;
    const activeTab = panel.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    activeTab?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    if (!panel.contains(document.activeElement)) {
      panel.focus({ preventScroll: true });
    }
  }, [activeId]);

  const handlePanelKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(e)) return;
    if (e.key === 'Escape' && !e.defaultPrevented) {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  const handleTabKeyDown = (
    e: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const nextIndex = resolveNextOverlayTabIndex(index, items.length, e.key);
    if (nextIndex === null) return;
    e.preventDefault();
    const target = items[nextIndex];
    if (!target) return;
    onSelect(target.id);
    const list = e.currentTarget.closest('[role="tablist"]');
    const tabs = list?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabs?.[nextIndex]?.focus();
  };

  return (
    <div
      className="nara-modal-backdrop nara-overlay-panel-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      data-testid={testId}
      onMouseDown={(e) => {
        backdropPointerDownRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && backdropPointerDownRef.current) {
          onClose();
        }
        backdropPointerDownRef.current = false;
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className={`nara-overlay-panel ${items.length === 0 ? 'single' : ''}`}
        onKeyDown={handlePanelKeyDown}
      >
        <aside className="nara-overlay-nav">
          <div className="nara-overlay-nav-head">
            <div className="nara-overlay-nav-title-wrap">
              {titleIcon && (
                <span className="nara-overlay-nav-title-icon" aria-hidden="true">
                  {titleIcon}
                </span>
              )}
              <h2 id={titleId} className="nara-overlay-nav-title">
                {title}
              </h2>
            </div>

            <div className="nara-overlay-mobile-actions">
              {headerMeta}
              <button
                type="button"
                className="nara-icon-btn nara-overlay-close-btn"
                onClick={onClose}
                aria-label={closeLabel}
                title={closeLabel}
              >
                <X size={16} />
              </button>
            </div>
          </div>

          {items.length > 0 && (
          <div
            className="nara-overlay-nav-list"
            role="tablist"
            aria-label={navAriaLabel}
          >
            {items.map((item, index) => {
              const selected = item.id === activeId;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  className={`nara-overlay-nav-item ${selected ? 'active' : ''}`}
                  title={item.title ?? item.label}
                  onClick={() => onSelect(item.id)}
                  onKeyDown={(e) => handleTabKeyDown(e, index)}
                >
                  <span className="nara-overlay-nav-item-icon" aria-hidden="true">
                    {item.icon}
                  </span>
                  <span className="nara-overlay-nav-item-label">{item.label}</span>
                  {item.badge !== undefined && item.badge !== null && (
                    <span
                      className={`nara-overlay-nav-badge ${
                        item.badgeVariant === 'err' ? 'err' : ''
                      }`}
                    >
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          )}

          {sidebarFooter && <div className="nara-overlay-nav-foot">{sidebarFooter}</div>}
        </aside>

        <div className="nara-overlay-content">
          <div className="nara-overlay-content-head">
            <h3 className="nara-overlay-content-title">
              {items.length === 0 && titleIcon && (
                <span className="nara-overlay-nav-title-icon" aria-hidden="true">
                  {titleIcon}
                </span>
              )}
              {activeTitle}
            </h3>
            <div className="nara-overlay-content-head-right">
              <button
                type="button"
                className="nara-icon-btn nara-overlay-close-btn nara-overlay-desktop-close"
                onClick={onClose}
                aria-label={closeLabel}
                title={`${closeLabel} (Esc)`}
              >
                <X size={16} />
              </button>
            </div>
          </div>

          <div
            ref={bodyScrollRef}
            className="nara-overlay-body"
            role={items.length > 0 ? 'tabpanel' : undefined}
            aria-label={items.length > 0 ? activeTitle : undefined}
          >
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}
