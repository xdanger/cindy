import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';
import {
  Check,
  FolderClosed,
  FolderPlus,
  Loader2,
  MessageSquare,
  Monitor,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { MOBILE_BREAKPOINT_PX } from '../responsive';
import type { RunnerDevice } from '../types';

export function isImeComposing(event: {
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}): boolean {
  return Boolean(
    event.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent?.isComposing ||
      event.nativeEvent?.keyCode === 229,
  );
}

/**
 * Computes viewport-safe popover placement relative to its anchor:
 * - Caps popover max-height to remaining viewport space so bottom controls stay reachable
 * - Flips upward automatically when space below is tight and space above is larger
 * - Horizontally clamps desktop popovers inside the viewport (narrow screens use CSS full-width)
 */
export function usePopoverViewportLayout(
  open: boolean,
  anchorRef: RefObject<HTMLElement | null>,
  popoverRef: RefObject<HTMLElement | null>,
  depsKey = '',
): { openUpward: boolean; compact: boolean; style: CSSProperties | undefined } {
  const [layout, setLayout] = useState<{
    openUpward: boolean;
    compact: boolean;
    maxHeight: number | null;
    maxWidth: number | null;
    shiftX: number;
  }>({ openUpward: false, compact: false, maxHeight: null, maxWidth: null, shiftX: 0 });

  useLayoutEffect(() => {
    if (!open || typeof window === 'undefined') {
      setLayout((prev) =>
        !prev.openUpward &&
        !prev.compact &&
        prev.maxHeight === null &&
        prev.maxWidth === null &&
        prev.shiftX === 0
          ? prev
          : { openUpward: false, compact: false, maxHeight: null, maxWidth: null, shiftX: 0 },
      );
      return;
    }
    const update = () => {
      const anchor = anchorRef.current;
      const popover = popoverRef.current;
      if (!anchor || !popover) return;

      const pad = 16;
      const gap = 12;
      const clipBoundary = anchor.closest<HTMLElement>('.nara-main-surface');
      const clipRect = clipBoundary?.getBoundingClientRect() ?? null;
      const minX = clipRect ? Math.max(pad, clipRect.left + pad) : pad;
      const maxX = clipRect
        ? Math.min(window.innerWidth - pad, clipRect.right - pad)
        : window.innerWidth - pad;
      const minY = clipRect ? Math.max(pad, clipRect.top + pad) : pad;
      const maxY = clipRect
        ? Math.min(window.innerHeight - pad, clipRect.bottom - pad)
        : window.innerHeight - pad;

      const anchorRect = anchor.getBoundingClientRect();
      const spaceBelow = Math.max(0, maxY - anchorRect.bottom - gap);
      const spaceAbove = Math.max(0, anchorRect.top - gap - minY);
      const openUpward = spaceBelow < 320 && spaceAbove > spaceBelow;
      const availableHeight = openUpward ? spaceAbove : spaceBelow;
      const maxHeight = Math.max(180, Math.floor(availableHeight));
      const availableWidth = clipRect ? Math.max(240, Math.floor(maxX - minX)) : null;
      const compact =
        window.innerWidth > MOBILE_BREAKPOINT_PX &&
        availableWidth !== null &&
        availableWidth < 520;

      let shiftX = 0;
      if (window.innerWidth > MOBILE_BREAKPOINT_PX) {
        const prevTransform = popover.style.transform;
        const prevMaxWidth = popover.style.maxWidth;
        popover.style.transform = '';
        if (availableWidth !== null) {
          popover.style.maxWidth = `${availableWidth}px`;
        }
        const popRect = popover.getBoundingClientRect();
        popover.style.transform = prevTransform;
        popover.style.maxWidth = prevMaxWidth;
        if (popRect.right > maxX) {
          shiftX = maxX - popRect.right;
        }
        if (popRect.left + shiftX < minX) {
          shiftX += minX - (popRect.left + shiftX);
        }
        shiftX = Math.round(shiftX);
      }

      setLayout((prev) =>
        prev.openUpward === openUpward &&
        prev.compact === compact &&
        prev.maxHeight === maxHeight &&
        prev.maxWidth === availableWidth &&
        prev.shiftX === shiftX
          ? prev
          : { openUpward, compact, maxHeight, maxWidth: availableWidth, shiftX },
      );
    };
    update();
    window.addEventListener('resize', update);
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => update()) : null;
    if (resizeObserver) {
      if (anchorRef.current) resizeObserver.observe(anchorRef.current);
      if (anchorRef.current?.parentElement) resizeObserver.observe(anchorRef.current.parentElement);
      const clipBoundary = anchorRef.current?.closest<HTMLElement>('.nara-main-surface');
      if (clipBoundary) resizeObserver.observe(clipBoundary);
    }
    return () => {
      window.removeEventListener('resize', update);
      resizeObserver?.disconnect();
    };
  }, [open, anchorRef, popoverRef, depsKey]);

  const style: CSSProperties | undefined =
    layout.maxHeight !== null || layout.maxWidth !== null || layout.shiftX !== 0
      ? {
          ...(layout.maxHeight !== null ? { maxHeight: `${layout.maxHeight}px` } : {}),
          ...(layout.maxWidth !== null ? { maxWidth: `${layout.maxWidth}px` } : {}),
          ...(layout.shiftX !== 0 ? { transform: `translateX(${layout.shiftX}px)` } : {}),
        }
      : undefined;

  return { openUpward: layout.openUpward, compact: layout.compact, style };
}

function formatPlatform(platform: string, t: ReturnType<typeof useI18n>['t']): string {
  const lower = platform.trim().toLowerCase();
  if (lower === 'darwin' || lower === 'macos' || lower === 'mac') return t('status.devices.platformMac');
  if (lower === 'win32' || lower === 'windows' || lower === 'win') return t('status.devices.platformWindows');
  if (lower === 'linux') return t('status.devices.platformLinux');
  if (lower === 'ios') return t('status.devices.platformIos');
  if (lower === 'android') return t('status.devices.platformAndroid');
  if (lower === 'web') return t('status.devices.platformWeb');
  return platform.trim();
}

export function formatWorkdirDisplay(rawPath: string): {
  basename: string;
  shortPath: string;
} {
  const normalized = rawPath.trim().replace(/[\\/]+$/, '');
  if (!normalized) return { basename: '', shortPath: '' };
  const segments = normalized.split(/[\\/]/).filter(Boolean);
  const basename = segments[segments.length - 1] ?? normalized;
  const shortPath = normalized
    .replace(/^\/Users\/[^/]+(?=\/|$)/, '~')
    .replace(/^\/home\/[^/]+(?=\/|$)/, '~')
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, '~');
  return { basename, shortPath };
}

export function isExplicitPathWorkdirQuery(query: string): boolean {
  const trimmed = query.trim();
  return (
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\\\') ||
    trimmed.startsWith('~') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('.\\') ||
    trimmed.startsWith('..\\') ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  );
}

export function isPathLikeWorkdirQuery(query: string): boolean {
  const trimmed = query.trim();
  return (
    isExplicitPathWorkdirQuery(trimmed) ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    /^[A-Za-z]:/.test(trimmed)
  );
}

export function filterWorkdirDirs(
  dirs: readonly string[],
  query: string,
  resolveDirName?: (dir: string) => string | null | undefined,
): string[] {
  const trimmedQuery = query.trim();
  const q = trimmedQuery.toLowerCase();
  if (!q) return [...dirs];
  const getDisplayName = (dir: string) =>
    resolveDirName?.(dir)?.trim() || formatWorkdirDisplay(dir).basename;
  const matches = dirs.filter((dir) => {
    const { basename, shortPath } = formatWorkdirDisplay(dir);
    const displayName = getDisplayName(dir);
    return (
      dir.toLowerCase().includes(q) ||
      displayName.toLowerCase().includes(q) ||
      basename.toLowerCase().includes(q) ||
      shortPath.toLowerCase().includes(q)
    );
  });
  // Keep an exact path match at the top, then (for non-explicit paths) a unique exact
  // display-label match, so Enter and click target the same first row.
  const exactPathIndex = matches.findIndex((dir) => dir === trimmedQuery);
  if (exactPathIndex > 0) {
    const [exact] = matches.splice(exactPathIndex, 1);
    matches.unshift(exact!);
  } else if (exactPathIndex < 0 && !isExplicitPathWorkdirQuery(trimmedQuery)) {
    const exactLabelIndices: number[] = [];
    for (let i = 0; i < matches.length; i += 1) {
      if (getDisplayName(matches[i]!).toLowerCase() === q) {
        exactLabelIndices.push(i);
      }
    }
    if (exactLabelIndices.length === 1 && exactLabelIndices[0]! > 0) {
      const [exactLabel] = matches.splice(exactLabelIndices[0]!, 1);
      matches.unshift(exactLabel!);
    }
  }
  return matches;
}

/**
 * Resolves the directory selected when pressing Enter in `WorkdirPicker`.
 * Precedence:
 * 1. Empty query -> No directory (`''`) when visible.
 * 2. Exact path match in `filteredDirs`.
 * 3. Explicit absolute/home/drive custom path when `showCustomRow` is active (never shadowed by an alias).
 * 4. Unique exact display-label match (e.g. `cindy/cindy` or a custom alias containing `/`).
 * 5. First filtered match when the query is not path-like.
 * 6. Custom directory input when `showCustomRow` is active, else first match / No directory.
 */
export function resolveWorkdirEnterSelection(opts: {
  query: string;
  filteredDirs: readonly string[];
  showCustomRow: boolean;
  showNoDirRow: boolean;
  resolveDirName?: (dir: string) => string | null | undefined;
}): string | null {
  const trimmedQuery = opts.query.trim();
  if (!trimmedQuery) {
    return opts.showNoDirRow ? '' : null;
  }
  const exactPath = opts.filteredDirs.find((dir) => dir === trimmedQuery);
  if (exactPath) return exactPath;

  if (opts.showCustomRow && isExplicitPathWorkdirQuery(trimmedQuery)) {
    return trimmedQuery;
  }

  const q = trimmedQuery.toLowerCase();
  const exactLabelMatches = opts.filteredDirs.filter((dir) => {
    const label = opts.resolveDirName?.(dir)?.trim() || formatWorkdirDisplay(dir).basename;
    return label.toLowerCase() === q;
  });
  if (exactLabelMatches.length === 1) {
    return exactLabelMatches[0]!;
  }

  if (opts.filteredDirs[0] && !isPathLikeWorkdirQuery(trimmedQuery)) {
    return opts.filteredDirs[0];
  }
  if (opts.showCustomRow) {
    return trimmedQuery;
  }
  if (opts.filteredDirs[0]) {
    return opts.filteredDirs[0];
  }
  if (opts.showNoDirRow) {
    return '';
  }
  return null;
}

export function DevicePicker({
  runners,
  value,
  open,
  onOpenChange,
  onSelect,
}: {
  runners: readonly RunnerDevice[];
  value: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (deviceId: string) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const closeAndRestoreFocus = () => {
    onOpenChange(false);
    window.requestAnimationFrame(() => triggerRef.current?.focus());
  };

  const selected = useMemo(
    () => runners.find((r) => r.deviceId === value) ?? null,
    [runners, value],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return runners;
    return runners.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.platform.toLowerCase().includes(q) ||
        r.deviceId.toLowerCase().includes(q),
    );
  }, [runners, query]);

  const { openUpward, style: popoverStyle } = usePopoverViewportLayout(
    open && runners.length > 0,
    anchorRef,
    popoverRef,
  );

  useEffect(() => {
    if (!open) {
      setQuery('');
      return;
    }
    const timer = window.setTimeout(() => searchRef.current?.focus(), 10);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (anchorRef.current && !anchorRef.current.contains(event.target as Node)) {
        onOpenChange(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      closeAndRestoreFocus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, onOpenChange]);

  const formatRunnerMeta = (runner: RunnerDevice): string => {
    const parts: string[] = [];
    const platform = formatPlatform(runner.platform, t);
    if (platform) parts.push(platform);
    if (runner.path && /direct|p2p/i.test(runner.path)) {
      parts.push(t('newThread.deviceRouteDirect'));
    } else if (runner.transport === 'agent-net' || runner.transport === 'device-link') {
      parts.push(t('newThread.deviceRouteRelay'));
    }
    if (typeof runner.rttMs === 'number' && Number.isFinite(runner.rttMs)) {
      parts.push(`${Math.round(runner.rttMs)} ms`);
    }
    parts.push(runner.busy ? t('newThread.deviceStatusBusy') : t('newThread.deviceStatusReady'));
    return parts.join(' · ');
  };

  return (
    <div className="nara-composer-picker-anchor" ref={anchorRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`nara-composer-pill${open ? ' is-open' : ''}${!selected ? ' is-muted' : ''}`}
        disabled={runners.length === 0}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('newThread.deviceLabel')}
        title={t('newThread.deviceTitle')}
        onClick={() => onOpenChange(!open)}
      >
        <Monitor size={14} className="nara-composer-pill-icon" aria-hidden="true" />
        <span className="nara-composer-pill-label">
          {selected ? selected.name : t('newThread.noOnlineDevice')}
        </span>
      </button>

      {open && runners.length > 0 && (
        <div
          ref={popoverRef}
          className={`nara-composer-popover nara-device-popover${openUpward ? ' is-upward' : ''}`}
          style={popoverStyle}
          role="dialog"
          aria-label={t('newThread.deviceTitle')}
        >
          <div className="nara-popover-search-wrap">
            <input
              ref={searchRef}
              type="text"
              className="nara-popover-search-input"
              placeholder={t('newThread.deviceSearchPlaceholder')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === 'Enter' && filtered[0]) {
                  e.preventDefault();
                  onSelect(filtered[0].deviceId);
                  closeAndRestoreFocus();
                }
              }}
            />
            {query && (
              <button
                type="button"
                className="nara-popover-search-clear"
                aria-label={t('threads.clearSearch')}
                onClick={() => setQuery('')}
              >
                <X size={12} />
              </button>
            )}
          </div>

          <div className="nara-popover-scroll" role="listbox">
            {filtered.length === 0 ? (
              <div className="nara-popover-empty">{t('newThread.noMatchingDevices')}</div>
            ) : (
              <div className="nara-popover-section">
                <div className="nara-popover-section-label">
                  {t('newThread.deviceGroupOnline')}
                </div>
                {filtered.map((runner) => {
                  const isSelected = runner.deviceId === value;
                  return (
                    <button
                      key={runner.deviceId}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      className={`nara-popover-row${isSelected ? ' is-selected' : ''}`}
                      onClick={() => {
                        onSelect(runner.deviceId);
                        closeAndRestoreFocus();
                      }}
                    >
                      <span className="nara-popover-row-body">
                        <span className="nara-popover-row-title">{runner.name}</span>
                        <span className="nara-popover-row-sub">
                          {formatRunnerMeta(runner)}
                        </span>
                      </span>
                      {isSelected && (
                        <Check size={14} className="nara-popover-check" aria-hidden="true" />
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function WorkdirPicker({
  value,
  recentDirs,
  resolveDirName,
  deviceName,
  loading,
  disabled,
  open,
  onOpenChange,
  onSelect,
}: {
  value: string;
  recentDirs: readonly string[];
  resolveDirName?: (dir: string) => string | null | undefined;
  deviceName?: string;
  loading?: boolean;
  disabled?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (dir: string) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const closeAndRestoreFocus = () => {
    onOpenChange(false);
    window.requestAnimationFrame(() => triggerRef.current?.focus());
  };

  const uniqueDirs = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    if (value.trim()) {
      seen.add(value.trim());
      list.push(value.trim());
    }
    for (const dir of recentDirs) {
      const trimmed = dir.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      list.push(trimmed);
    }
    return list;
  }, [value, recentDirs]);

  const trimmedQuery = query.trim();
  const filteredDirs = useMemo(
    () => filterWorkdirDirs(uniqueDirs, trimmedQuery, resolveDirName),
    [uniqueDirs, trimmedQuery, resolveDirName],
  );

  const exactMatch = useMemo(
    () => Boolean(trimmedQuery && uniqueDirs.some((d) => d === trimmedQuery)),
    [trimmedQuery, uniqueDirs],
  );
  const showCustomRow = Boolean(trimmedQuery && !exactMatch);
  const showNoDirRow =
    !trimmedQuery ||
    t('newThread.workdirNone').toLowerCase().includes(trimmedQuery.toLowerCase());

  const { openUpward, style: popoverStyle } = usePopoverViewportLayout(
    open,
    anchorRef,
    popoverRef,
  );

  useEffect(() => {
    if (!open) {
      setQuery('');
      return;
    }
    const timer = window.setTimeout(() => searchRef.current?.focus(), 10);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (anchorRef.current && !anchorRef.current.contains(event.target as Node)) {
        onOpenChange(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      closeAndRestoreFocus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, onOpenChange]);

  const selectedDisplay = formatWorkdirDisplay(value);
  const selectedResolved = value.trim() ? resolveDirName?.(value.trim())?.trim() : '';
  const pillLabel = selectedResolved || selectedDisplay.basename || t('newThread.workdirPillEmpty');

  return (
    <div className="nara-composer-picker-anchor" ref={anchorRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`nara-composer-pill${open ? ' is-open' : ''}${!value.trim() ? ' is-muted' : ''}`}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('newThread.workdirLabel')}
        title={value.trim() || t('newThread.workdirTitle')}
        onClick={() => onOpenChange(!open)}
      >
        <FolderClosed size={14} className="nara-composer-pill-icon" aria-hidden="true" />
        <span className="nara-composer-pill-label">{pillLabel}</span>
      </button>

      {open && (
        <div
          ref={popoverRef}
          className={`nara-composer-popover nara-workdir-popover${openUpward ? ' is-upward' : ''}`}
          style={popoverStyle}
          role="dialog"
          aria-label={t('newThread.workdirLabel')}
        >
          <div className="nara-popover-search-wrap">
            <input
              ref={searchRef}
              type="text"
              className="nara-popover-search-input"
              placeholder={
                deviceName
                  ? t('newThread.workdirSearchPlaceholder', { device: deviceName })
                  : t('newThread.workdirSearchPlaceholderGeneric')
              }
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  const nextSelection = resolveWorkdirEnterSelection({
                    query: trimmedQuery,
                    filteredDirs,
                    showCustomRow,
                    showNoDirRow,
                    resolveDirName,
                  });
                  if (nextSelection !== null) {
                    onSelect(nextSelection);
                    closeAndRestoreFocus();
                  }
                }
              }}
            />
            {query && (
              <button
                type="button"
                className="nara-popover-search-clear"
                aria-label={t('threads.clearSearch')}
                onClick={() => setQuery('')}
              >
                <X size={12} />
              </button>
            )}
          </div>

          <div className="nara-popover-scroll" role="listbox">
            {showCustomRow && (
              <button
                type="button"
                role="option"
                aria-selected={false}
                className="nara-popover-row nara-workdir-row"
                onClick={() => {
                  onSelect(trimmedQuery);
                  closeAndRestoreFocus();
                }}
              >
                <span className="nara-popover-row-icon">
                  <FolderPlus size={15} aria-hidden="true" />
                </span>
                <span className="nara-popover-row-body">
                  <span className="nara-popover-row-title">
                    {t('newThread.workdirUseCustom', { path: trimmedQuery })}
                  </span>
                </span>
              </button>
            )}

            {showNoDirRow && (
              <button
                type="button"
                role="option"
                aria-selected={!value.trim()}
                className={`nara-popover-row nara-workdir-row${!value.trim() ? ' is-selected' : ''}`}
                onClick={() => {
                  onSelect('');
                  closeAndRestoreFocus();
                }}
              >
                <span className="nara-popover-row-icon">
                  <MessageSquare size={14} aria-hidden="true" />
                </span>
                <span className="nara-popover-row-body">
                  <span className="nara-popover-row-title">{t('newThread.workdirNone')}</span>
                  <span className="nara-popover-row-sub">{t('newThread.workdirNoneDesc')}</span>
                </span>
                {!value.trim() && (
                  <Check size={14} className="nara-popover-check" aria-hidden="true" />
                )}
              </button>
            )}

            {filteredDirs.length > 0 ? (
              <div className="nara-popover-section">
                {!trimmedQuery && (
                  <div className="nara-popover-section-label">
                    {t('newThread.workdirGroupRecent')}
                  </div>
                )}
                {filteredDirs.map((dir) => {
                  const isSelected = dir === value.trim();
                  const { basename, shortPath } = formatWorkdirDisplay(dir);
                  const displayName = resolveDirName?.(dir)?.trim() || basename;
                  return (
                    <button
                      key={dir}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      className={`nara-popover-row nara-workdir-row${isSelected ? ' is-selected' : ''}`}
                      onClick={() => {
                        onSelect(dir);
                        closeAndRestoreFocus();
                      }}
                    >
                      <span className="nara-popover-row-icon">
                        <FolderClosed size={15} aria-hidden="true" />
                      </span>
                      <span className="nara-popover-row-body">
                        <span className="nara-popover-row-title">{displayName}</span>
                        <span className="nara-popover-row-sub" title={dir}>
                          {shortPath}
                        </span>
                      </span>
                      {isSelected && (
                        <Check size={14} className="nara-popover-check" aria-hidden="true" />
                      )}
                    </button>
                  );
                })}
              </div>
            ) : loading && !trimmedQuery ? (
              <div className="nara-popover-empty" aria-busy="true">
                <span className="nara-spin" style={{ display: 'inline-flex' }} aria-hidden="true">
                  <Loader2 size={14} />
                </span>
              </div>
            ) : !showCustomRow && !showNoDirRow ? (
              <div className="nara-popover-empty">{t('newThread.noMatchingWorkdirs')}</div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
