/**
 * `/` slash-command suggest popover aligned 1:1 with Desktop's `SlashCommandPalette.tsx`.
 *
 * Geometry & interactions:
 * - 320px panel (viewport-clamped on narrow mobile screens), 400px default max-height,
 *   36px row height, 12px radius, anchored above the composer (flips downward when near top).
 * - Focused row keyboard navigation + mouse hover, `onMouseDown` preventDefault so the editor
 *   never loses focus, right-side Official badge or source tag (`user` / `skill` / `agent-cmd`).
 * - 280px description tooltip portaled to `document.body`, positioned right of the panel and
 *   flipped left when out of room; gracefully folds inline into a compact footer on narrow
 *   mobile viewports where neither side fits without overlapping the panel.
 */
import {
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { BadgeCheck } from 'lucide-react';
import { useI18n } from '../i18n';
import { Spinner } from './Spinner';
import { useDismissableLayer } from './useDismissableLayer';
import {
  builtInSkillDescriptionKey,
  isCindyOfficialSlashCommand,
  isSlashCommandUnavailable,
  slashCommandDisplayName,
  slashCommandMetaLabelKey,
  type NaraSlashCommand,
} from '../slashCommands';
import { slashCommandOptionId } from '../useSlashCommands';

const TOOLTIP_W = 280;
const TOOLTIP_GAP = 8;
const VIEWPORT_PAD = 8;
const TOOLTIP_FALLBACK_H = 100;
const PANEL_GAP = 8;
const ROW_HEIGHT = 36;
const PANEL_PADDING_Y = 6;
const VIRTUAL_OVERSCAN = 6;

type TooltipMeasure = {
  key: string | null;
  height: number;
};

export interface SlashCommandPaletteProps {
  query: string;
  commands: readonly NaraSlashCommand[];
  loading?: boolean;
  showBuddyNewHint?: boolean;
  focusedIndex: number;
  listboxId?: string;
  onFocusedIndexChange: (index: number) => void;
  onSelect: (command: NaraSlashCommand) => void;
  onClose: () => void;
  /** Container ref for the composer card so clicking inside the composer doesn't dismiss via outside-click. */
  composerContainerRef?: RefObject<HTMLElement | null>;
  maxHeight?: number;
}

function accessibleName(cmd: NaraSlashCommand): string {
  return cmd.kind === 'desktop' && cmd.meta
    ? `${slashCommandDisplayName(cmd)} ${cmd.meta}`
    : slashCommandDisplayName(cmd);
}

export function SlashCommandPalette({
  query,
  commands,
  loading = false,
  showBuddyNewHint = false,
  focusedIndex,
  listboxId,
  onFocusedIndexChange,
  onSelect,
  onClose,
  composerContainerRef,
  maxHeight = 400,
}: SlashCommandPaletteProps) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const focusedRef = useRef<HTMLButtonElement | null>(null);
  const prevFocusedIndexRef = useRef(-1);

  const [panelScroll, setPanelScroll] = useState(0);
  const [panelLayout, setPanelLayout] = useState<{
    openDownward: boolean;
    maxHeight: number;
  }>({ openDownward: false, maxHeight });
  const [tooltipMeasure, setTooltipMeasure] = useState<TooltipMeasure>({
    key: null,
    height: TOOLTIP_FALLBACK_H,
  });
  const [tooltipPos, setTooltipPos] = useState<{
    left: number;
    top: number;
    maxHeight: number;
  } | null>(null);

  useDismissableLayer({
    refs: composerContainerRef ? [rootRef, tooltipRef, composerContainerRef] : [rootRef, tooltipRef],
    pointerEvent: 'mousedown',
    pointerTarget: 'document',
    onPointerDownOutside: onClose,
  });

  const maxScrollTop = Math.max(
    0,
    commands.length * ROW_HEIGHT + PANEL_PADDING_Y * 2 - panelLayout.maxHeight,
  );
  const effectiveScrollTop = Math.max(0, Math.min(panelScroll, maxScrollTop));
  const visibleRowCount = Math.max(1, Math.ceil(panelLayout.maxHeight / ROW_HEIGHT));
  const startIndex = Math.max(
    0,
    Math.floor(Math.max(0, effectiveScrollTop - PANEL_PADDING_Y) / ROW_HEIGHT) - VIRTUAL_OVERSCAN,
  );
  const endIndex = Math.min(commands.length, startIndex + visibleRowCount + VIRTUAL_OVERSCAN * 2 + 1);
  const topSpacerHeight = startIndex * ROW_HEIGHT;
  const bottomSpacerHeight = (commands.length - endIndex) * ROW_HEIGHT;
  const visibleCommands = commands.slice(startIndex, endIndex);
  const offscreenFocusedBefore = focusedIndex >= 0 && focusedIndex < startIndex ? commands[focusedIndex] : undefined;
  const offscreenFocusedAfter =
    focusedIndex >= endIndex && focusedIndex < commands.length ? commands[focusedIndex] : undefined;

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const focusMoved = prevFocusedIndexRef.current !== focusedIndex;
    prevFocusedIndexRef.current = focusedIndex;
    const viewportHeight = panel.clientHeight > 0 ? panel.clientHeight : panelLayout.maxHeight;
    const contentHeight = Math.max(
      panel.scrollHeight,
      commands.length * ROW_HEIGHT + PANEL_PADDING_Y * 2,
    );
    const clampedMax = Math.max(0, contentHeight - viewportHeight);
    let nextScroll = Math.max(0, Math.min(panel.scrollTop, clampedMax));
    if (focusMoved && focusedIndex >= 0 && focusedIndex < commands.length) {
      const rowTop = PANEL_PADDING_Y + focusedIndex * ROW_HEIGHT;
      const rowBottom = rowTop + ROW_HEIGHT;
      if (rowTop - PANEL_PADDING_Y < nextScroll) {
        nextScroll = Math.max(0, rowTop - PANEL_PADDING_Y);
      } else if (rowBottom + PANEL_PADDING_Y > nextScroll + viewportHeight) {
        nextScroll = rowBottom + PANEL_PADDING_Y - viewportHeight;
      }
    }
    if (panel.scrollTop !== nextScroll) {
      panel.scrollTop = nextScroll;
    }
    setPanelScroll((prev) => (prev === nextScroll ? prev : nextScroll));
  }, [focusedIndex, commands.length, panelLayout.maxHeight]);

  // Compute panel vertical direction (prefer upward like Desktop; flip downward if near top of viewport).
  useLayoutEffect(() => {
    const computePanelLayout = () => {
      const anchor = composerContainerRef?.current ?? rootRef.current?.parentElement;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const vv = window.visualViewport;
      const isZoomed = typeof vv?.scale === 'number' && vv.scale > 1.01;
      const visibleTop = vv && !isZoomed ? Math.max(0, vv.offsetTop) : 0;
      const visibleBottom =
        vv && !isZoomed ? visibleTop + vv.height : window.innerHeight;
      const spaceAbove = Math.max(0, rect.top - visibleTop - PANEL_GAP - VIEWPORT_PAD);
      const spaceBelow = Math.max(0, visibleBottom - rect.bottom - PANEL_GAP - VIEWPORT_PAD);
      const openDownward = spaceAbove < 180 && spaceBelow > spaceAbove;
      const available = openDownward ? spaceBelow : spaceAbove;
      const nextMaxHeight = Math.max(120, Math.min(maxHeight, Math.floor(available || maxHeight)));
      setPanelLayout((prev) =>
        prev.openDownward === openDownward && prev.maxHeight === nextMaxHeight
          ? prev
          : { openDownward, maxHeight: nextMaxHeight },
      );
    };
    computePanelLayout();
    const vv = window.visualViewport;
    window.addEventListener('resize', computePanelLayout);
    window.addEventListener('scroll', computePanelLayout, true);
    vv?.addEventListener('resize', computePanelLayout);
    vv?.addEventListener('scroll', computePanelLayout);
    return () => {
      window.removeEventListener('resize', computePanelLayout);
      window.removeEventListener('scroll', computePanelLayout, true);
      vv?.removeEventListener('resize', computePanelLayout);
      vv?.removeEventListener('scroll', computePanelLayout);
    };
  }, [composerContainerRef, maxHeight, commands.length]);

  const focusedCmd = commands[focusedIndex];
  const focusedDescKey = focusedCmd ? builtInSkillDescriptionKey(focusedCmd) : undefined;
  const focusedDescription = focusedCmd
    ? isSlashCommandUnavailable(focusedCmd)
      ? t('commandPalette.projectSkillNotLoaded')
      : focusedDescKey
        ? t(focusedDescKey)
        : focusedCmd.description?.trim() || ''
    : '';
  const tooltipKey = focusedCmd
    ? `${focusedCmd.kind}:${focusedCmd.name}:${focusedDescription}`
    : null;
  const tooltipHeight =
    tooltipMeasure.key === tooltipKey ? tooltipMeasure.height : TOOLTIP_FALLBACK_H;

  // Position side description tooltip in viewport coords via portal (exact Desktop behavior).
  // Returns null when viewport is too narrow to fit TOOLTIP_W on either right or left without overlap.
  useLayoutEffect(() => {
    if (!focusedCmd || !focusedDescription) {
      setTooltipPos(null);
      return;
    }
    const compute = () => {
      const panel = panelRef.current;
      if (!panel) return;
      const panelRect = panel.getBoundingClientRect();
      const rowRect = focusedRef.current?.getBoundingClientRect();
      const viewportW = window.innerWidth;
      const viewportH = window.innerHeight;
      const rightLeft = panelRect.right + TOOLTIP_GAP;
      const fitsRight = rightLeft + TOOLTIP_W + VIEWPORT_PAD <= viewportW;
      const leftPos = panelRect.left - TOOLTIP_GAP - TOOLTIP_W;
      const fitsLeft = leftPos >= VIEWPORT_PAD;
      if (!fitsRight && !fitsLeft) {
        setTooltipPos(null);
        return;
      }
      const left = fitsRight ? rightLeft : leftPos;
      const bottomBoundary = Math.min(panelRect.bottom, viewportH - VIEWPORT_PAD);
      const tooltipMaxHeight = Math.max(
        1,
        Math.min(panelLayout.maxHeight, bottomBoundary - VIEWPORT_PAD),
      );
      const measuredHeight = Math.min(tooltipHeight, tooltipMaxHeight);
      const fallbackTop = focusedIndex >= endIndex ? panelRect.bottom : panelRect.top;
      const rawTop = (rowRect?.top ?? fallbackTop) - 6;
      const top = Math.max(VIEWPORT_PAD, Math.min(rawTop, bottomBoundary - measuredHeight));
      setTooltipPos({
        left: Math.round(left),
        top: Math.round(top),
        maxHeight: Math.round(tooltipMaxHeight),
      });
    };
    compute();
    window.addEventListener('resize', compute);
    window.addEventListener('scroll', compute, true);
    return () => {
      window.removeEventListener('resize', compute);
      window.removeEventListener('scroll', compute, true);
    };
  }, [focusedCmd, focusedIndex, endIndex, focusedDescription, panelScroll, commands.length, panelLayout.maxHeight, tooltipHeight]);

  const sideTooltipVisible = Boolean(focusedCmd && focusedDescription && tooltipPos);

  useLayoutEffect(() => {
    if (!sideTooltipVisible || !tooltipKey) return;
    const tooltip = tooltipRef.current;
    if (!tooltip) return;
    const update = () => {
      const next = Math.max(1, Math.round(tooltip.getBoundingClientRect().height));
      setTooltipMeasure((prev) =>
        prev.key === tooltipKey && prev.height === next ? prev : { key: tooltipKey, height: next },
      );
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(tooltip);
    return () => observer.disconnect();
  }, [sideTooltipVisible, tooltipKey]);

  const showInlineDescription = Boolean(focusedCmd && focusedDescription && !tooltipPos);

  const renderOption = (cmd: NaraSlashCommand, idx: number, offscreen = false) => {
    const focused = idx === focusedIndex;
    const unavailable = isSlashCommandUnavailable(cmd);
    const official = isCindyOfficialSlashCommand(cmd);
    const metaKey = slashCommandMetaLabelKey(cmd);
    const meta = metaKey ? t(metaKey) : cmd.kind === 'desktop' ? (cmd.meta ?? null) : null;
    return (
      <button
        key={`${cmd.kind}:${cmd.name}`}
        id={listboxId ? slashCommandOptionId(listboxId, idx) : undefined}
        ref={focused && !offscreen ? focusedRef : undefined}
        type="button"
        role="option"
        tabIndex={offscreen ? -1 : undefined}
        aria-selected={focused}
        aria-setsize={commands.length}
        aria-posinset={idx + 1}
        aria-disabled={unavailable || undefined}
        aria-label={
          unavailable
            ? `${accessibleName(cmd)}: ${t('commandPalette.projectSkillNotLoaded')}`
            : accessibleName(cmd)
        }
        title={unavailable ? t('commandPalette.projectSkillNotLoaded') : undefined}
        className={`nara-slash-palette-row${focused ? ' is-focused' : ''}${unavailable ? ' is-unavailable' : ''}`}
        onMouseDown={(e) => {
          if (e.button === 0) e.preventDefault();
        }}
        onClick={() => {
          if (unavailable) return;
          onSelect(cmd);
        }}
        onMouseEnter={() => onFocusedIndexChange(idx)}
      >
        <span className="nara-slash-palette-name">{slashCommandDisplayName(cmd)}</span>
        {official ? (
          <span
            className="nara-slash-official-badge"
            title={t('commandPalette.officialDetail')}
          >
            <BadgeCheck size={12} strokeWidth={2} aria-hidden="true" />
            <span>{t('commandPalette.official')}</span>
          </span>
        ) : (
          meta && <span className="nara-slash-palette-meta">{meta}</span>
        )}
      </button>
    );
  };

  return (
    <div
      ref={rootRef}
      className={`nara-slash-palette-root${panelLayout.openDownward ? ' is-downward' : ''}`}
    >
      <div
        ref={panelRef}
        id={listboxId}
        role="listbox"
        aria-label={t('commandPalette.ariaLabel')}
        className="nara-slash-palette-panel"
        style={{ maxHeight: panelLayout.maxHeight }}
        onScroll={(e) => setPanelScroll(e.currentTarget.scrollTop)}
      >
        {loading && commands.length === 0 ? (
          <div className="nara-slash-palette-empty" aria-busy="true">
            <Spinner size={14} />
          </div>
        ) : commands.length === 0 ? (
          showBuddyNewHint && query.trim().toLowerCase() === 'new' ? (
            <p role="status" className="nara-slash-palette-hint">
              {t('commandPalette.buddyNewHint')}
            </p>
          ) : (
            <div className="nara-slash-palette-empty">
              {t('commandPalette.noMatchingCommands')}
            </div>
          )
        ) : (
          <>
            {offscreenFocusedBefore && (
              <div className="nara-sr-only">{renderOption(offscreenFocusedBefore, focusedIndex, true)}</div>
            )}
            {topSpacerHeight > 0 && <div style={{ height: topSpacerHeight }} aria-hidden="true" />}
            {visibleCommands.map((cmd, offset) => renderOption(cmd, startIndex + offset))}
            {bottomSpacerHeight > 0 && <div style={{ height: bottomSpacerHeight }} aria-hidden="true" />}
            {offscreenFocusedAfter && (
              <div className="nara-sr-only">{renderOption(offscreenFocusedAfter, focusedIndex, true)}</div>
            )}
          </>
        )}

        {showInlineDescription && focusedCmd && (
          <div className="nara-slash-palette-inline-desc">
            <div className="nara-slash-palette-inline-desc-text">{focusedDescription}</div>
          </div>
        )}
      </div>

      {sideTooltipVisible &&
        focusedCmd &&
        tooltipPos &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={tooltipRef}
            className="nara-slash-palette-tooltip"
            style={{
              left: tooltipPos.left,
              top: tooltipPos.top,
              maxHeight: tooltipPos.maxHeight,
            }}
            onMouseDown={(e) => e.preventDefault()}
          >
            <div className="nara-slash-palette-tooltip-title">
              {slashCommandDisplayName(focusedCmd)}
            </div>
            <div className="nara-slash-palette-tooltip-body">{focusedDescription}</div>
          </div>,
          document.body,
        )}
    </div>
  );
}
