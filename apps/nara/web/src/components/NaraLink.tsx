import {
  createContext,
  useContext,
  useMemo,
  type AnchorHTMLAttributes,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import {
  NARA_HASH_ANCHOR_JUMP_EVENT,
  isHashOnlyHref,
  resolveInternalNaraLink,
  type InternalNaraLink,
} from '../router';

export type InternalLinkNavigator = (target: InternalNaraLink) => void;
export type HashLinkNavigator = (hash: string) => void;
export interface HashLinkContextValue {
  onNavigateHash: HashLinkNavigator;
  resolveHashHref?: (hash: string) => string | null;
}

const NaraLinkNavigationContext = createContext<InternalLinkNavigator | null>(null);
const NaraHashLinkContext = createContext<HashLinkContextValue | null>(null);

export function NaraLinkNavigationProvider({
  onNavigate,
  children,
}: {
  onNavigate: InternalLinkNavigator;
  children: ReactNode;
}) {
  return (
    <NaraLinkNavigationContext.Provider value={onNavigate}>
      {children}
    </NaraLinkNavigationContext.Provider>
  );
}

export function useInternalLinkNavigator(): InternalLinkNavigator | null {
  return useContext(NaraLinkNavigationContext);
}

export function NaraHashLinkProvider({
  onNavigateHash,
  resolveHashHref,
  children,
}: {
  onNavigateHash: HashLinkNavigator;
  resolveHashHref?: (hash: string) => string | null;
  children: ReactNode;
}) {
  const value = useMemo(
    () => ({ onNavigateHash, resolveHashHref }),
    [onNavigateHash, resolveHashHref],
  );
  return (
    <NaraHashLinkContext.Provider value={value}>
      {children}
    </NaraHashLinkContext.Provider>
  );
}

export function useHashLinkNavigator(): HashLinkNavigator | null {
  return useContext(NaraHashLinkContext)?.onNavigateHash ?? null;
}

export function isPlainLeftClick(
  event: Pick<
    ReactMouseEvent<HTMLElement>,
    'button' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'defaultPrevented'
  >,
): boolean {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

export interface NaraLinkProps
  extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'target' | 'rel'> {
  href?: string;
  /** Optional callback invoked right before in-app SPA navigation (e.g. closing a modal). */
  onInternalNavigate?: () => void;
}

/**
 * Anchor element that keeps external links opening in a new tab while navigating
 * internal Nara SPA routes (and in-page `#hash` anchors) in the current tab.
 *
 * Plain left-clicks on internal Nara links perform instant SPA navigation when inside
 * `NaraLinkNavigationProvider`; modifier clicks (Cmd/Ctrl/Shift/Alt) and non-primary
 * clicks preserve native browser behavior.
 */
export function NaraLink({
  href,
  onClick,
  onInternalNavigate,
  children,
  ...rest
}: NaraLinkProps) {
  const navigateInternal = useInternalLinkNavigator();
  const hashContext = useContext(NaraHashLinkContext);
  const navigateHash = hashContext?.onNavigateHash ?? null;
  const hashOnly = isHashOnlyHref(href);
  const internalTarget = hashOnly ? null : resolveInternalNaraLink(href);
  const isExternal = Boolean(href) && !hashOnly && internalTarget === null;
  const trimmedHref = href?.trim() ?? '';
  const renderedHref =
    hashOnly && trimmedHref.startsWith('#msg=') && hashContext?.resolveHashHref
      ? (hashContext.resolveHashHref(trimmedHref) ?? href)
      : href;

  const handleClick = (event: ReactMouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (internalTarget && !internalTarget.requiresReload && navigateInternal && isPlainLeftClick(event)) {
      event.preventDefault();
      onInternalNavigate?.();
      navigateInternal(internalTarget);
      return;
    }
    if (hashOnly && isPlainLeftClick(event)) {
      onInternalNavigate?.();
      if (trimmedHref.startsWith('#msg=')) {
        if (navigateHash) {
          event.preventDefault();
          navigateHash(trimmedHref);
          return;
        }
        if (typeof window !== 'undefined' && window.location.hash === trimmedHref) {
          event.preventDefault();
          window.dispatchEvent(new Event(NARA_HASH_ANCHOR_JUMP_EVENT));
        }
      }
    }
  };

  return (
    <a
      {...rest}
      href={renderedHref}
      target={isExternal ? '_blank' : undefined}
      rel={isExternal ? 'noreferrer noopener' : undefined}
      onClick={internalTarget || hashOnly || onClick ? handleClick : undefined}
    >
      {children}
    </a>
  );
}
