import { Component, createElement, useLayoutEffect, useRef, type MutableRefObject, type ReactElement, type RefObject } from 'react';

export const SIDEBAR_SCROLL_KEY_ATTR = 'data-scroll-key';

export const USER_SCROLL_SETTLE_MS = 150;

export interface ScrollAnchorRow {
  key: string;
  top: number;
  bottom: number;
}

export interface ScrollAnchorInput {
  visibleRows: readonly ScrollAnchorRow[];
  topsAfter: ReadonlyMap<string, number>;
  viewportHeight: number;
  pointerOffset: number | null;
  preferredKey: string | null;
}

export function scrollAnchorShift(input: ScrollAnchorInput): number | null {
  const { visibleRows, topsAfter, viewportHeight, pointerOffset, preferredKey } = input;
  const shiftOf = (row: ScrollAnchorRow) => topsAfter.get(row.key)! - row.top;
  const persisting = visibleRows.filter((row) => topsAfter.has(row.key));
  if (persisting.length === 0) return null;
  const preferred = preferredKey === null ? undefined : persisting.find((row) => row.key === preferredKey);
  if (preferred) return shiftOf(preferred);
  const weightByShift = new Map<number, number>();
  for (const row of persisting) {
    const shift = Math.round(shiftOf(row));
    const visibleHeight = Math.max(0, Math.min(row.bottom, viewportHeight) - Math.max(row.top, 0));
    weightByShift.set(shift, (weightByShift.get(shift) ?? 0) + visibleHeight);
  }
  const underPointer =
    pointerOffset === null
      ? undefined
      : persisting.find((row) => row.top <= pointerOffset && pointerOffset < row.bottom);
  const firstStarting = persisting.find((row) => row.top >= 0) ?? persisting[0];
  const tieOrder = [underPointer, firstStarting, ...persisting].filter(
    (row): row is ScrollAnchorRow => row !== undefined,
  );
  let best = tieOrder[0];
  let bestWeight = weightByShift.get(Math.round(shiftOf(best)))!;
  for (const row of tieOrder) {
    const weight = weightByShift.get(Math.round(shiftOf(row)))!;
    if (weight > bestWeight) {
      best = row;
      bestWeight = weight;
    }
  }
  return shiftOf(best);
}

export function correctedScrollTop(input: { scrollTop: number; shift: number; maxScrollTop: number }): number {
  const target = input.scrollTop + input.shift;
  return Math.min(Math.max(target, 0), Math.max(input.maxScrollTop, 0));
}

interface ScrollSnapshot {
  visibleRows: ScrollAnchorRow[];
  viewportHeight: number;
  pointerOffset: number | null;
  preferredKey: string | null;
}

function keyedRows(list: HTMLElement): HTMLElement[] {
  return Array.from(list.querySelectorAll<HTMLElement>(`[${SIDEBAR_SCROLL_KEY_ATTR}]`));
}

function focusedRowKey(list: HTMLElement): string | null {
  const active = list.ownerDocument.activeElement;
  if (!(active instanceof HTMLElement) || !list.contains(active)) return null;
  const editing = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active.isContentEditable;
  if (!editing && !active.matches(':focus-visible')) return null;
  return active.closest(`[${SIDEBAR_SCROLL_KEY_ATTR}]`)?.getAttribute(SIDEBAR_SCROLL_KEY_ATTR) ?? null;
}

function captureSnapshot(
  list: HTMLElement,
  pointerClientY: number | null,
  preferredKey: string | null,
): ScrollSnapshot | null {
  const wantedKey = preferredKey ?? focusedRowKey(list);
  if (list.scrollTop <= 0 && wantedKey === null) return null;
  const rows = keyedRows(list);
  const listTop = list.getBoundingClientRect().top;
  const viewportHeight = list.clientHeight;
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].getBoundingClientRect().bottom - listTop <= 0) lo = mid + 1;
    else hi = mid;
  }
  const visibleRows: ScrollAnchorRow[] = [];
  for (let index = lo; index < rows.length; index += 1) {
    const rect = rows[index].getBoundingClientRect();
    const top = rect.top - listTop;
    if (top >= viewportHeight) break;
    visibleRows.push({ key: rows[index].getAttribute(SIDEBAR_SCROLL_KEY_ATTR)!, top, bottom: rect.bottom - listTop });
  }
  const anchorKey = visibleRows.some((row) => row.key === wantedKey) ? wantedKey : null;
  if (list.scrollTop <= 0 && anchorKey === null) return null;
  return {
    visibleRows,
    viewportHeight,
    pointerOffset: pointerClientY === null ? null : pointerClientY - listTop,
    preferredKey: anchorKey,
  };
}

function restoreSnapshot(list: HTMLElement, snapshot: ScrollSnapshot): void {
  const wanted = new Set(snapshot.visibleRows.map((row) => row.key));
  const listTop = list.getBoundingClientRect().top;
  const topsAfter = new Map<string, number>();
  for (const row of keyedRows(list)) {
    const key = row.getAttribute(SIDEBAR_SCROLL_KEY_ATTR)!;
    if (wanted.has(key)) topsAfter.set(key, row.getBoundingClientRect().top - listTop);
  }
  const shift = scrollAnchorShift({
    visibleRows: snapshot.visibleRows,
    topsAfter,
    viewportHeight: snapshot.viewportHeight,
    pointerOffset: snapshot.pointerOffset,
    preferredKey: snapshot.preferredKey,
  });
  if (shift === null || Math.abs(shift) < 1) return;
  list.scrollTop = correctedScrollTop({
    scrollTop: list.scrollTop,
    shift,
    maxScrollTop: list.scrollHeight - list.clientHeight,
  });
}

interface ScrollAnchorTracker {
  listRef: RefObject<HTMLElement | null>;
  preferredKeyRef: MutableRefObject<string | null>;
  pointerClientY: number | null;
  lastUserScrollAt: number;
  correctedScrollTop: number | null;
}

interface SidebarScrollAnchorProps {
  layoutKey: string;
  tracker: ScrollAnchorTracker;
}

class SidebarScrollAnchor extends Component<SidebarScrollAnchorProps> {
  getSnapshotBeforeUpdate(prevProps: SidebarScrollAnchorProps): ScrollSnapshot | null {
    const { layoutKey, tracker } = this.props;
    const list = tracker.listRef.current;
    if (prevProps.layoutKey === layoutKey || !list) return null;
    if (performance.now() - tracker.lastUserScrollAt < USER_SCROLL_SETTLE_MS) return null;
    return captureSnapshot(list, tracker.pointerClientY, tracker.preferredKeyRef.current);
  }

  componentDidUpdate(prevProps: SidebarScrollAnchorProps, _state: unknown, snapshot: ScrollSnapshot | null) {
    if (prevProps.layoutKey === this.props.layoutKey) return;
    const { tracker } = this.props;
    tracker.preferredKeyRef.current = null;
    const list = tracker.listRef.current;
    if (!list || !snapshot) return;
    restoreSnapshot(list, snapshot);
    tracker.correctedScrollTop = list.scrollTop;
  }

  render() {
    return null;
  }
}

export function useSidebarScrollAnchor(
  listRef: RefObject<HTMLElement | null>,
  layoutKey: string,
  preferredKeyRef: MutableRefObject<string | null>,
): ReactElement {
  const trackerRef = useRef<ScrollAnchorTracker | null>(null);
  trackerRef.current ??= {
    listRef,
    preferredKeyRef,
    pointerClientY: null,
    lastUserScrollAt: Number.NEGATIVE_INFINITY,
    correctedScrollTop: null,
  };
  const tracker = trackerRef.current;

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    let lastScrollTop = list.scrollTop;
    const onPointerMove = (event: PointerEvent) => {
      tracker.pointerClientY = event.pointerType === 'touch' ? null : event.clientY;
    };
    const onPointerLeave = () => {
      tracker.pointerClientY = null;
    };
    const markUserScroll = () => {
      tracker.lastUserScrollAt = performance.now();
    };
    const onScroll = () => {
      const corrected = tracker.correctedScrollTop;
      tracker.correctedScrollTop = null;
      const ownCorrection = corrected !== null && Math.abs(list.scrollTop - corrected) < 1;
      if (!ownCorrection && Math.abs(list.scrollTop - lastScrollTop) >= 1) markUserScroll();
      lastScrollTop = list.scrollTop;
    };
    const userInputs = ['wheel', 'touchmove'] as const;
    list.addEventListener('pointermove', onPointerMove, { passive: true });
    list.addEventListener('pointerleave', onPointerLeave, { passive: true });
    list.addEventListener('scroll', onScroll, { passive: true });
    for (const type of userInputs) list.addEventListener(type, markUserScroll, { passive: true });
    return () => {
      list.removeEventListener('pointermove', onPointerMove);
      list.removeEventListener('pointerleave', onPointerLeave);
      list.removeEventListener('scroll', onScroll);
      for (const type of userInputs) list.removeEventListener(type, markUserScroll);
    };
  }, [listRef, tracker]);

  return createElement(SidebarScrollAnchor, { layoutKey, tracker });
}
