import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ClipboardType, Copy, Reply, type LucideIcon } from 'lucide-react';
import { useI18n, type MessageKey } from '../i18n';
import { clampRangeTo, isSelectionLeftOut, readSelectionContent } from '../selectionContent';
import {
  SHORTCUT_DEFINITIONS,
  detectIsMac,
  formatShortcutForAria,
  formatShortcutForDisplay,
  isEditableEventTarget,
  loadShortcutOverrides,
  matchGlobalShortcutAction,
  matchesShortcut,
  resolveShortcutBindings,
  type SelectionShortcutActionId,
  type ShortcutBindings,
} from '../shortcuts';
import { copyRichTextToClipboard, copyTextToClipboard } from '../threadContextMenuModel';

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface SelectionToolbarPlacement {
  left: number;
  top: number;
  side: 'above' | 'below';
}

const VIEWPORT_MARGIN = 8;
const SELECTION_GAP = 10;
/** Room left on a touch screen for the selection handles below and the system menu above. */
const TOUCH_GAP_BELOW = 44;
const TOUCH_GAP_ABOVE = 60;

/**
 * Where the toolbar goes for a selection. With a mouse it sits at the end the selection was
 * dragged to: under the last line of a selection made downwards, otherwise over the line the
 * drag ended on. On a touch screen it stays clear of the system's own selection controls.
 */
export function placeSelectionToolbar(input: {
  focusRect: Box;
  selectionRect: Box;
  backward: boolean;
  /** Horizontal position to centre on instead of the end of the selection. */
  anchorX: number | null;
  size: { width: number; height: number };
  viewport: Box;
  coarse: boolean;
}): SelectionToolbarPlacement {
  const { focusRect, selectionRect, backward, anchorX, size, viewport, coarse } = input;
  const minTop = viewport.top + VIEWPORT_MARGIN;
  const maxTop = viewport.bottom - VIEWPORT_MARGIN - size.height;
  const fits = (top: number) => top >= minTop && top <= maxTop;

  let centerX: number;
  let above: number;
  let below: number;
  let preferBelow: boolean;
  if (coarse) {
    centerX = (selectionRect.left + selectionRect.right) / 2;
    above = selectionRect.top - TOUCH_GAP_ABOVE - size.height;
    below = selectionRect.bottom + TOUCH_GAP_BELOW;
    preferBelow = true;
  } else {
    centerX = anchorX ?? (backward ? focusRect.left : focusRect.right);
    above = focusRect.top - SELECTION_GAP - size.height;
    below = focusRect.bottom + SELECTION_GAP;
    const multiline = selectionRect.bottom - selectionRect.top > (focusRect.bottom - focusRect.top) * 1.5;
    preferBelow = multiline && !backward;
  }

  const side: 'above' | 'below' =
    preferBelow ? (fits(below) || !fits(above) ? 'below' : 'above') : fits(above) || !fits(below) ? 'above' : 'below';
  const top = Math.min(Math.max(side === 'below' ? below : above, minTop), Math.max(minTop, maxTop));
  const minLeft = viewport.left + VIEWPORT_MARGIN;
  const maxLeft = viewport.right - VIEWPORT_MARGIN - size.width;
  const left = Math.min(Math.max(centerX - size.width / 2, minLeft), Math.max(minLeft, maxLeft));
  return { left, top, side };
}

interface SelectionTarget {
  range: Range;
  backward: boolean;
  anchorX: number | null;
}

interface Point {
  x: number;
  y: number;
}

function visibleRects(range: Range): DOMRect[] {
  const rects = Array.from(range.getClientRects());
  const solid = rects.filter((rect) => rect.width > 0.5 && rect.height > 0);
  return solid.length > 0 ? solid : rects;
}

function unionRect(rects: readonly DOMRect[]): Box {
  return {
    left: Math.min(...rects.map((rect) => rect.left)),
    top: Math.min(...rects.map((rect) => rect.top)),
    right: Math.max(...rects.map((rect) => rect.right)),
    bottom: Math.max(...rects.map((rect) => rect.bottom)),
  };
}

/** Whether `rect`, inside `node`, is scrolled out of a pane between `node` and `root`. */
function isClippedByPane(root: Element, node: Node, rect: Box): boolean {
  let el = node.nodeType === 1 ? (node as Element) : node.parentElement;
  while (el && el !== root) {
    // Only a box that clips on an axis hides what overflows it on that axis.
    const style = window.getComputedStyle(el);
    const clipsX = style.overflowX !== 'visible' && el.scrollWidth > el.clientWidth + 1;
    const clipsY = style.overflowY !== 'visible' && el.scrollHeight > el.clientHeight + 1;
    if (clipsX || clipsY) {
      const pane = el.getBoundingClientRect();
      if (clipsX && (rect.right < pane.left || rect.left > pane.right)) return true;
      if (clipsY && (rect.bottom < pane.top || rect.top > pane.bottom)) return true;
    }
    el = el.parentElement;
  }
  return false;
}

function isCoarsePointer(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
}

/** The selection as the toolbar acts on it, or null when there is nothing in `root` to act on. */
function readSelectionTarget(root: Element, pointer: Point | null): SelectionTarget | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const anchor = selection.anchorNode;
  if (!anchor || !root.contains(anchor)) return null;
  const anchorEl = anchor.nodeType === 1 ? (anchor as Element) : anchor.parentElement;
  if (anchorEl?.closest('input, textarea, [contenteditable="true"]')) return null;
  if (!selection.toString().trim()) return null;

  const live = selection.getRangeAt(0);
  const range = clampRangeTo(live, root);
  if (isSelectionLeftOut(range, root)) return null;
  const rects = visibleRects(range);
  if (rects.length === 0) return null;
  const backward =
    selection.anchorNode === live.endContainer &&
    selection.anchorOffset === live.endOffset &&
    !(selection.focusNode === live.endContainer && selection.focusOffset === live.endOffset);

  // A drag released away from the end of the text leaves the toolbar under the pointer.
  let anchorX: number | null = null;
  if (pointer) {
    const focusRect = backward ? rects[0]! : rects[rects.length - 1]!;
    const edge = backward ? focusRect.left : focusRect.right;
    const farAcross = Math.abs(pointer.x - edge) > 32;
    const farDown = pointer.y < focusRect.top - focusRect.height || pointer.y > focusRect.bottom + focusRect.height;
    if (farAcross || farDown) anchorX = pointer.x;
  }
  return { range, backward, anchorX };
}

function sameTarget(a: SelectionTarget | null, b: SelectionTarget | null): boolean {
  if (!a || !b) return a === b;
  return (
    a.range.startContainer === b.range.startContainer &&
    a.range.startOffset === b.range.startOffset &&
    a.range.endContainer === b.range.endContainer &&
    a.range.endOffset === b.range.endOffset &&
    a.backward === b.backward
  );
}

interface SelectionAction {
  id: SelectionShortcutActionId;
  labelKey: MessageKey;
  combo: string;
  icon: LucideIcon;
}

const ACTION_ICONS: Readonly<Record<SelectionShortcutActionId, LucideIcon>> = {
  replyToSelection: Reply,
  copySelectionMarkdown: Copy,
  copySelectionStyled: ClipboardType,
};

const SELECTION_ACTIONS: readonly SelectionAction[] = SHORTCUT_DEFINITIONS.flatMap((def) =>
  def.category === 'selection'
    ? [
        {
          id: def.id as SelectionShortcutActionId,
          labelKey: def.labelKey,
          combo: def.defaultCombo,
          icon: ACTION_ICONS[def.id as SelectionShortcutActionId],
        },
      ]
    : [],
);

function isEditableKeyTarget(event: Event): boolean {
  if (isEditableEventTarget(event.target) || isEditableEventTarget(document.activeElement)) {
    return true;
  }
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  return path.some((node) => isEditableEventTarget(node));
}

interface RangeSnapshot {
  startContainer: Node;
  startOffset: number;
  endContainer: Node;
  endOffset: number;
}

function captureLiveRange(): RangeSnapshot | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  return {
    startContainer: range.startContainer,
    startOffset: range.startOffset,
    endContainer: range.endContainer,
    endOffset: range.endOffset,
  };
}

function matchesLiveRange(snapshot: RangeSnapshot | null): boolean {
  if (!snapshot) return false;
  const current = captureLiveRange();
  return (
    current !== null &&
    current.startContainer === snapshot.startContainer &&
    current.startOffset === snapshot.startOffset &&
    current.endContainer === snapshot.endContainer &&
    current.endOffset === snapshot.endOffset
  );
}

function isCopyForRoot(event: ClipboardEvent, root: Element | null): boolean {
  if (!root || isEditableKeyTarget(event)) return false;
  if (event.target instanceof Node && root.contains(event.target)) return true;
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return false;
  const anchor = selection.anchorNode;
  if (!anchor || !root.contains(anchor)) return false;
  if (
    event.target === document ||
    event.target === document.body ||
    event.target === document.documentElement
  ) {
    return true;
  }
  return event.target instanceof Node && selection.getRangeAt(0).intersectsNode(event.target);
}

function isToolbarUncovered(el: HTMLElement): boolean {
  if (typeof document.elementFromPoint !== 'function') return true;
  const box = el.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return false;
  const hit = (x: number, y: number) => {
    const topmost = document.elementFromPoint(x, y);
    return Boolean(topmost && el.contains(topmost));
  };
  if (hit(box.left + box.width / 2, box.top + box.height / 2)) return true;
  for (const button of Array.from(el.querySelectorAll<HTMLElement>('button'))) {
    const rect = button.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0 && hit(rect.left + rect.width / 2, rect.top + rect.height / 2)) {
      return true;
    }
  }
  return false;
}

export function matchSelectionShortcutAction(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'> & { code?: string },
  isMac: boolean,
  globalBindings?: ShortcutBindings,
): SelectionAction | undefined {
  if (event.metaKey || event.ctrlKey || event.altKey) return undefined;
  if (event.shiftKey && globalBindings && matchGlobalShortcutAction(event, globalBindings, isMac, { inInput: false })) {
    return undefined;
  }
  const unshifted = {
    key: event.key,
    code: event.code,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
  };
  return SELECTION_ACTIONS.find((entry) => matchesShortcut(unshifted, entry.combo, isMac));
}

export interface SelectionToolbarProps {
  /** The transcript a selection has to start in. */
  rootRef: RefObject<HTMLElement | null>;
  scopeKey?: string;
  shortcutBindings?: ShortcutBindings;
  /** False while the transcript is not what the reader is looking at. */
  active: boolean;
  /** Whether the composer can take a quote right now. */
  canReply: boolean;
  canReplyTo?: (range: Range) => boolean;
  replyLabelKey?: MessageKey;
  /** Puts the quote into the composer; false leaves the selection as it is. */
  onReply: (markdown: string, range: Range) => boolean;
  onCopied: (kind: 'markdown' | 'styled', ok: boolean) => void;
}

/**
 * Quick actions for text selected in the transcript: quote it in a reply, or copy it as
 * Markdown or with its formatting. Each also answers to its single key while the toolbar shows.
 */
export function SelectionToolbar({
  rootRef,
  scopeKey,
  shortcutBindings,
  active,
  canReply: replyAllowed,
  canReplyTo,
  replyLabelKey,
  onReply,
  onCopied,
}: SelectionToolbarProps) {
  const { t } = useI18n();
  const [target, setTarget] = useState<SelectionTarget | null>(null);
  const canReply = replyAllowed && (!target || !canReplyTo || canReplyTo(target.range));
  const targetRef = useRef(target);
  targetRef.current = target;
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  /** The toolbar is on screen, so its keys apply. */
  const shownRef = useRef(false);
  const onReplyRef = useRef(onReply);
  onReplyRef.current = onReply;
  const onCopiedRef = useRef(onCopied);
  onCopiedRef.current = onCopied;
  const activeRef = useRef(active);
  activeRef.current = active;
  const canReplyRef = useRef(canReply);
  canReplyRef.current = canReply;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const shortcutBindingsRef = useRef(shortcutBindings);
  shortcutBindingsRef.current = shortcutBindings;

  const position = useCallback(() => {
    const el = toolbarRef.current;
    const root = rootRef.current;
    const current = targetRef.current;
    shownRef.current = false;
    if (!el) return;
    el.style.visibility = 'hidden';
    if (!root || !current) return;
    const rects = visibleRects(current.range);
    if (rects.length === 0) return;
    const focusRect = current.backward ? rects[0]! : rects[rects.length - 1]!;
    // Scrolled out of the transcript: nothing to point at until it comes back.
    const rootRect = root.getBoundingClientRect();
    if (focusRect.bottom < rootRect.top || focusRect.top > rootRect.bottom) return;
    const focusNode = current.backward ? current.range.startContainer : current.range.endContainer;
    if (isClippedByPane(root, focusNode, focusRect)) return;

    const vv = window.visualViewport;
    const screen: Box = vv
      ? { left: vv.offsetLeft, top: vv.offsetTop, right: vv.offsetLeft + vv.width, bottom: vv.offsetTop + vv.height }
      : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
    // Kept over the transcript, clear of the header above it and the composer below.
    const viewport: Box = {
      ...screen,
      top: Math.max(screen.top, rootRect.top),
      bottom: Math.min(screen.bottom, rootRect.bottom),
    };
    const placed = placeSelectionToolbar({
      focusRect,
      selectionRect: unionRect(rects),
      backward: current.backward,
      anchorX: current.anchorX,
      size: { width: el.offsetWidth, height: el.offsetHeight },
      viewport,
      coarse: isCoarsePointer(),
    });
    el.style.left = `${Math.round(placed.left)}px`;
    el.style.top = `${Math.round(placed.top)}px`;
    el.dataset.side = placed.side;
    // A label wider than its button stays on screen when the toolbar sits at an edge.
    for (const tip of Array.from(el.querySelectorAll<HTMLElement>('.nara-selection-tip'))) {
      const button = tip.parentElement!;
      const center = placed.left + button.offsetLeft + button.offsetWidth / 2;
      const half = tip.offsetWidth / 2;
      const shift =
        Math.max(0, screen.left + VIEWPORT_MARGIN - (center - half)) -
        Math.max(0, center + half - (screen.right - VIEWPORT_MARGIN));
      tip.style.setProperty('--nara-selection-tip-shift', `${Math.round(shift)}px`);
    }
    el.style.visibility = 'visible';
    shownRef.current = true;
  }, [rootRef]);

  useLayoutEffect(() => {
    position();
  }, [position, target, canReply]);

  // Follow the selection: shown once a drag ends, or as it changes by keyboard or touch.
  useEffect(() => {
    if (!active) {
      setTarget(null);
      return;
    }
    let dragging = false;
    let copiedRange: RangeSnapshot | null = null;
    let pointerUpTimer: number | null = null;
    let changeTimer: number | null = null;
    let hideTimer: number | null = null;
    let frame: number | null = null;

    const clearPointerUpTimer = () => {
      if (pointerUpTimer === null) return false;
      window.clearTimeout(pointerUpTimer);
      pointerUpTimer = null;
      return true;
    };

    const apply = (next: SelectionTarget | null) => {
      if (hideTimer !== null) {
        window.clearTimeout(hideTimer);
        hideTimer = null;
      }
      // A tap on the toolbar collapses a touch selection before the tap itself arrives.
      if (!next && targetRef.current && isCoarsePointer()) {
        hideTimer = window.setTimeout(() => {
          hideTimer = null;
          setTarget(null);
        }, 300);
        return;
      }
      setTarget((prev) => (sameTarget(prev, next) ? prev : next));
    };
    const update = (pointer: Point | null) => {
      if (copiedRange !== null) {
        if (matchesLiveRange(copiedRange)) return;
        copiedRange = null;
      }
      const root = rootRef.current;
      apply(root ? readSelectionTarget(root, pointer) : null);
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse' || event.button !== 0) return;
      if (event.target instanceof Node && toolbarRef.current?.contains(event.target)) return;
      clearPointerUpTimer();
      copiedRange = null;
      dragging = true;
      setTarget(null);
    };
    const onPointerUp = (event: PointerEvent) => {
      if (!dragging) return;
      const root = rootRef.current;
      const inside = root && event.target instanceof Node && root.contains(event.target);
      const pointer = inside ? { x: event.clientX, y: event.clientY } : null;
      // The browser settles the selection after the button is released.
      clearPointerUpTimer();
      pointerUpTimer = window.setTimeout(() => {
        pointerUpTimer = null;
        dragging = false;
        update(pointer);
      }, 0);
    };
    const onPointerCancel = () => {
      clearPointerUpTimer();
      copiedRange = null;
      dragging = false;
    };
    const onCopy = (event: ClipboardEvent) => {
      if (!isCopyForRoot(event, rootRef.current)) return;
      copiedRange = captureLiveRange();
      if (clearPointerUpTimer()) dragging = false;
      if (changeTimer !== null) {
        window.clearTimeout(changeTimer);
        changeTimer = null;
      }
      if (hideTimer !== null) {
        window.clearTimeout(hideTimer);
        hideTimer = null;
      }
      setTarget(null);
    };
    const onSelectionChange = () => {
      if (dragging || changeTimer !== null) return;
      changeTimer = window.setTimeout(() => {
        changeTimer = null;
        if (!dragging) update(null);
      }, 100);
    };
    const onLayoutChange = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        position();
      });
    };

    const root = rootRef.current;
    const vv = window.visualViewport;
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('pointerup', onPointerUp, true);
    document.addEventListener('pointercancel', onPointerCancel, true);
    window.addEventListener('blur', onPointerCancel);
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('copy', onCopy);
    // Captured, so a code block or table scrolled sideways inside the transcript counts too.
    root?.addEventListener('scroll', onLayoutChange, { capture: true, passive: true });
    window.addEventListener('resize', onLayoutChange);
    vv?.addEventListener('resize', onLayoutChange);
    vv?.addEventListener('scroll', onLayoutChange);
    update(null);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointerup', onPointerUp, true);
      document.removeEventListener('pointercancel', onPointerCancel, true);
      window.removeEventListener('blur', onPointerCancel);
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('copy', onCopy);
      root?.removeEventListener('scroll', onLayoutChange, { capture: true });
      window.removeEventListener('resize', onLayoutChange);
      vv?.removeEventListener('resize', onLayoutChange);
      vv?.removeEventListener('scroll', onLayoutChange);
      clearPointerUpTimer();
      copiedRange = null;
      if (changeTimer !== null) window.clearTimeout(changeTimer);
      if (hideTimer !== null) window.clearTimeout(hideTimer);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [active, position, rootRef]);

  const pendingReplyTimerRef = useRef<number | null>(null);
  const clearPendingReply = useCallback(() => {
    if (pendingReplyTimerRef.current !== null) {
      window.clearTimeout(pendingReplyTimerRef.current);
      pendingReplyTimerRef.current = null;
    }
  }, []);

  useLayoutEffect(() => {
    clearPendingReply();
    setTarget(null);
  }, [scopeKey, clearPendingReply]);

  useLayoutEffect(() => {
    if (!active || !canReply) clearPendingReply();
    return clearPendingReply;
  }, [active, canReply, clearPendingReply]);

  const run = useCallback(
    async (id: SelectionShortcutActionId, options?: { deferReply?: boolean }) => {
      const root = rootRef.current;
      const current = targetRef.current;
      if (!root || !current) return;
      const content = readSelectionContent(current.range, root);
      const markdown = content.markdown || content.text;
      if (!markdown) return;
      if (id === 'replyToSelection') {
        if (!activeRef.current || !canReplyRef.current) return;
        if (options?.deferReply) {
          if (pendingReplyTimerRef.current !== null) return;
          const capturedScope = scopeKeyRef.current;
          pendingReplyTimerRef.current = window.setTimeout(() => {
            pendingReplyTimerRef.current = null;
            if (!activeRef.current || !canReplyRef.current || scopeKeyRef.current !== capturedScope) return;
            if (onReplyRef.current(markdown, current.range)) setTarget(null);
          }, 0);
          return;
        }
        clearPendingReply();
        if (onReplyRef.current(markdown, current.range)) setTarget(null);
        return;
      }
      const styled = id === 'copySelectionStyled';
      const ok = styled
        ? await copyRichTextToClipboard(content.html, content.text)
        : await copyTextToClipboard(markdown);
      onCopiedRef.current(styled ? 'styled' : 'markdown', ok);
      if (!ok) return;
      window.getSelection()?.removeAllRanges();
      setTarget(null);
    },
    [clearPendingReply, rootRef],
  );

  const hasTarget = target !== null;
  useEffect(() => {
    if (!hasTarget) return;
    const isMac = detectIsMac();
    const onKeyDown = (event: KeyboardEvent) => {
      if (!shownRef.current || event.defaultPrevented || event.repeat) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableKeyTarget(event)) return;
      const el = toolbarRef.current;
      if (!el || !isToolbarUncovered(el)) return;
      const globalBindings = event.shiftKey
        ? (shortcutBindingsRef.current ?? resolveShortcutBindings(loadShortcutOverrides()))
        : undefined;
      const action = matchSelectionShortcutAction(event, isMac, globalBindings);
      if (!action || (action.id === 'replyToSelection' && !canReply)) return;
      const root = rootRef.current;
      const fresh = root ? readSelectionTarget(root, null) : null;
      if (!sameTarget(fresh, targetRef.current)) {
        targetRef.current = fresh;
        setTarget(fresh);
      }
      if (!fresh) return;
      event.preventDefault();
      event.stopPropagation();
      void run(action.id, { deferReply: true });
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [hasTarget, canReply, run, rootRef]);

  if (!target) return null;
  const isMac = detectIsMac();
  return createPortal(
    <div
      ref={toolbarRef}
      className="nara-selection-toolbar"
      role="toolbar"
      aria-label={t('selection.toolbar')}
      style={{ visibility: 'hidden' }}
      // Pressing a button must not take the selection it is about to act on.
      onMouseDown={(event) => event.preventDefault()}
    >
      {SELECTION_ACTIONS.map((action) => {
        if (action.id === 'replyToSelection' && !canReply) return null;
        const Icon = action.icon;
        const label = t((action.id === 'replyToSelection' && replyLabelKey) || action.labelKey);
        return (
          <button
            key={action.id}
            type="button"
            className="nara-msg-action-btn nara-selection-btn"
            aria-label={label}
            aria-keyshortcuts={formatShortcutForAria(action.combo, isMac)}
            onClick={() => void run(action.id)}
          >
            <Icon size={14} />
            <span className="nara-selection-tip" aria-hidden="true">
              {label}
              <kbd className="nara-selection-kbd">{formatShortcutForDisplay(action.combo, isMac)}</kbd>
            </span>
          </button>
        );
      })}
    </div>,
    document.body,
  );
}
