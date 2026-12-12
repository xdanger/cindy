import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Sparkles,
  X,
  Zap,
  ZapOff,
} from 'lucide-react';
import {
  ANTIGRAVITY_HARNESS_NAME,
  ANTIGRAVITY_MARK_PATH,
  GOOGLE_GEMINI_MARK_PATH,
} from '@cindy/maker-shared/branding';
import { orderEffortsForDisplay } from '@cindy/model-providers/effort-resolution';
import { useI18n, type MessageKey } from '../i18n';
import {
  filterModelItems,
  listedModelCatalog,
  resolveSelectedModel,
  selectionForItem,
  switchSelectionHarness,
  type FallbackModelDisplay,
  type ListedSourceCurrent,
  type ModelIconKind,
  type ModelPickerCatalog,
  type ModelPickerItem,
  type ModelSelectionState,
  type PickerHarnessId,
} from '../modelPicker';
import type { ModelSpeed } from '../types';
import { usePopoverViewportLayout } from './ComposerPickers';
import { isImeComposing } from '../ime';
import { ModelQuotaDetail, ModelQuotaMeter, useModelQuotas } from './ModelQuota';
import { Spinner } from './Spinner';
import { useDismissableLayer } from './useDismissableLayer';

const ANTHROPIC_PATH =
  'M13.827 3.52h3.603L24 20h-3.603l-6.57-16.48zm-7.258 0h3.767L16.906 20h-3.674l-1.343-3.461H5.017l-1.344 3.461H0L6.57 3.52zm4.132 9.876L8.453 7.247 6.205 13.396z';

const OPENAI_PATH =
  'M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.142-.08 4.778-2.758a.795.795 0 0 0 .393-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.495 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.787a4.49 4.49 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.674zm2.01-3.026l-.142-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365l2.602-1.5 2.607 1.5v2.999l-2.607 1.5-2.602-1.5z';


type ActiveSubmenu = 'harness' | 'effort' | 'speed' | null;

export function ModelBrandIcon({
  kind,
  size = 14,
}: {
  kind: ModelIconKind;
  size?: number;
}) {
  if (kind === 'anthropic') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="currentColor"
        aria-hidden="true"
        className="nara-model-brand-svg"
      >
        <path d={ANTHROPIC_PATH} />
      </svg>
    );
  }
  if (kind === 'openai') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="currentColor"
        aria-hidden="true"
        className="nara-model-brand-svg"
      >
        <path d={OPENAI_PATH} />
      </svg>
    );
  }
  if (kind === 'gemini') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="currentColor"
        aria-hidden="true"
        className="nara-model-brand-svg"
      >
        <path d={GOOGLE_GEMINI_MARK_PATH} />
      </svg>
    );
  }
  if (kind === 'antigravity') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="currentColor"
        aria-hidden="true"
        className="nara-model-brand-svg"
      >
        <path d={ANTIGRAVITY_MARK_PATH} />
      </svg>
    );
  }
  return <Sparkles size={size} aria-hidden="true" className="nara-model-brand-svg" />;
}

function AntigravityBadgeIcon({ size = 13 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className="nara-model-plugin-mark"
    >
      <path d={ANTIGRAVITY_MARK_PATH} />
    </svg>
  );
}

function WindowUnverifiedHint({
  label,
  size = 13,
  decorative = false,
}: {
  label: string;
  size?: number;
  decorative?: boolean;
}) {
  return (
    <span
      className="nara-model-window-hint"
      role={decorative ? undefined : 'img'}
      title={label}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative || undefined}
    >
      <CircleAlert size={size} aria-hidden="true" />
    </span>
  );
}

/** Keeps Fast (single bolt) and Ultrafast (double bolt) distinct even in monochrome text. */
function ModelSpeedIcon({
  mode,
  size = 13,
  className = 'nara-model-speed-icon',
}: {
  mode: ModelSpeed;
  size?: number;
  className?: string;
}) {
  if (mode === false) {
    return <ZapOff size={size} className={className} aria-hidden="true" />;
  }
  if (mode === 'ultrafast') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        aria-hidden="true"
      >
        <path d="M11.5 2 2 13h5l-2 9L15.5 10h-5l1-8Z" fill="currentColor" stroke="none" />
        <path d="m16 3-1 5h6L10 21" />
      </svg>
    );
  }
  return <Zap size={size} className={className} aria-hidden="true" />;
}

function effortLabel(effort: string, t: (key: MessageKey) => string): string {
  switch (effort) {
    case 'minimal':
      return t('newThread.effort.minimal');
    case 'low':
      return t('newThread.effort.low');
    case 'medium':
      return t('newThread.effort.medium');
    case 'high':
      return t('newThread.effort.high');
    case 'xhigh':
      return t('newThread.effort.xhigh');
    case 'max':
      return t('newThread.effort.max');
    case 'ultra':
      return t('newThread.effort.ultra');
    default:
      return effort ? effort[0]!.toUpperCase() + effort.slice(1) : '';
  }
}

function speedLabel(speed: ModelSpeed, t: (key: MessageKey) => string): string {
  if (speed === 'ultrafast') return t('newThread.speed.ultrafast');
  if (speed === true) return t('newThread.speed.fast');
  return t('newThread.speed.standard');
}

function formatLocalizedDisambiguation(
  item: ModelPickerItem,
  t: (key: MessageKey) => string,
): string {
  const parts: string[] = [];
  if (item.sourceTag) parts.push(item.sourceTag);
  const harness = item.harnesses.find((h) => h.id === item.defaultHarness);
  if (item.kind === 'builtin' && harness && item.harnesses.length > 1) {
    parts.push(harness.label);
  }
  if (item.defaultEffort) {
    parts.push(effortLabel(item.defaultEffort, t));
  }
  if (item.defaultSpeed !== false) {
    parts.push(speedLabel(item.defaultSpeed, t));
  }
  return parts.join(' · ');
}

function groupItemsByProvider(items: readonly ModelPickerItem[]): Array<{
  key: string;
  label: string;
  items: ModelPickerItem[];
}> {
  const groups: Array<{ key: string; label: string; items: ModelPickerItem[] }> = [];
  const byKey = new Map<string, { key: string; label: string; items: ModelPickerItem[] }>();
  for (const item of items) {
    const key = `${item.agentDeviceId ?? ''}:${item.providerId}`;
    const label = item.agentDeviceName
      ? `${item.providerName} · ${item.agentDeviceName}`
      : item.providerName;
    let group = byKey.get(key);
    if (!group) {
      group = { key, label, items: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.items.push(item);
  }
  return groups;
}

export interface ModelChangeCue {
  id: number;
  model: boolean;
  effort: boolean;
  speed: boolean;
}

export function ModelPicker({
  catalog,
  selection,
  fallbackDisplay = null,
  committedDisplay = null,
  preparationStatus,
  preparationError = null,
  loading,
  switching = false,
  disabled,
  disabledTitle = null,
  changeCue = null,
  homeDeviceName = null,
  homeDeviceId = null,
  currentSource = null,
  open: controlledOpen,
  onOpenChange,
  onSelect,
}: {
  catalog: ModelPickerCatalog;
  selection: ModelSelectionState | null;
  fallbackDisplay?: FallbackModelDisplay | null;
  committedDisplay?: FallbackModelDisplay | null;
  preparationStatus?: 'preparing' | 'failed';
  preparationError?: string | null;
  loading: boolean;
  switching?: boolean;
  disabled: boolean;
  disabledTitle?: string | null;
  /** Emit when the selection changed without the user picking it: a spotlight sweeps the changed part(s) once. */
  changeCue?: ModelChangeCue | null;
  homeDeviceName?: string | null;
  homeDeviceId?: string | null;
  currentSource?: ListedSourceCurrent | null;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onSelect: (next: ModelSelectionState) => void;
}) {
  const { t } = useI18n();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const [query, setQuery] = useState('');
  const [showOtherModels, setShowOtherModels] = useState(false);
  const [activeSubmenu, setActiveSubmenu] = useState<ActiveSubmenu>(null);
  const [previewItemId, setPreviewItemId] = useState<string | null>(null);
  // Only a cue emitted while mounted plays, so reopening the composer never replays an old cue.
  const seenChangeCueIdRef = useRef(changeCue?.id ?? 0);
  const [playingCue, setPlayingCue] = useState<ModelChangeCue | null>(null);
  const [cueEpoch, setCueEpoch] = useState(0);
  useEffect(() => {
    if (!changeCue) {
      setPlayingCue(null);
      return;
    }
    if (changeCue.id === seenChangeCueIdRef.current) return;
    seenChangeCueIdRef.current = changeCue.id;
    if (!changeCue.model && !changeCue.effort && !changeCue.speed) {
      setPlayingCue(null);
      return;
    }
    setPlayingCue(changeCue);
    setCueEpoch(changeCue.id);
  }, [changeCue]);
  useEffect(() => {
    if (open) setPlayingCue(null);
  }, [open]);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const harnessBtnRef = useRef<HTMLButtonElement | null>(null);
  const effortBtnRef = useRef<HTMLButtonElement | null>(null);
  const speedBtnRef = useRef<HTMLButtonElement | null>(null);
  const otherModelsBtnRef = useRef<HTMLButtonElement | null>(null);
  // Tracks submenus opened via mouse hover so a subsequent click keeps them open instead of closing.
  const hoverOpenedSubmenuRef = useRef<ActiveSubmenu>(null);
  const skipNextSearchAutoFocusRef = useRef(false);

  const closeAndRestoreFocus = () => {
    setOpen(false);
    window.requestAnimationFrame(() => triggerRef.current?.focus());
  };

  const openSubmenuOnHover = (submenu: Exclude<ActiveSubmenu, null>, pointerType: string) => {
    if (pointerType !== 'mouse') return;
    if (activeSubmenu !== submenu) {
      hoverOpenedSubmenuRef.current = submenu;
      setActiveSubmenu(submenu);
    }
  };

  const toggleSubmenuOnClick = (submenu: Exclude<ActiveSubmenu, null>) => {
    if (activeSubmenu === submenu && hoverOpenedSubmenuRef.current === submenu) {
      // Hover already opened this submenu; clicking pins it open rather than immediately closing.
      hoverOpenedSubmenuRef.current = null;
      return;
    }
    hoverOpenedSubmenuRef.current = null;
    setActiveSubmenu((prev) => (prev === submenu ? null : submenu));
  };

  const resolved = useMemo(
    () => resolveSelectedModel(selection, catalog),
    [selection, catalog],
  );
  const resolvedItem = resolved?.item ?? null;
  const lastSourceRef = useRef<{
    itemId: string;
    source: ListedSourceCurrent | null;
  } | null>(null);
  if (resolvedItem && selection) {
    lastSourceRef.current = {
      itemId: selection.itemId,
      source:
        resolvedItem.kind === 'builtin'
          ? { agentDeviceId: resolvedItem.agentDeviceId ?? null, providerId: resolvedItem.providerId }
          : null,
    };
  }
  const rememberedSource =
    !resolvedItem &&
    selection &&
    lastSourceRef.current?.itemId === selection.itemId
      ? lastSourceRef.current.source
      : null;
  const fallbackSource = rememberedSource ?? currentSource;
  const currentProviderId = resolvedItem
    ? resolvedItem.kind === 'builtin'
      ? resolvedItem.providerId
      : ''
    : (fallbackSource?.providerId ?? '');
  const currentDeviceId = resolvedItem
    ? (resolvedItem.agentDeviceId ?? null)
    : (fallbackSource?.agentDeviceId ?? null);
  const listed = useMemo(
    () =>
      listedModelCatalog(
        catalog,
        currentProviderId
          ? { agentDeviceId: currentDeviceId, providerId: currentProviderId }
          : null,
      ),
    [catalog, currentProviderId, currentDeviceId],
  );

  const hasModels = catalog.allItems.length > 0;
  const { quotas, nowMs: quotaNowMs } = useModelQuotas(open && hasModels, listed.allItems, homeDeviceId);
  const layoutDepsKey = `${showOtherModels ? 'other' : 'main'}:${resolved?.item.id ?? ''}:${String(resolved?.speed ?? false)}`;
  const { openUpward, compact, style: popoverStyle } = usePopoverViewportLayout(
    open && hasModels,
    anchorRef,
    popoverRef,
    layoutDepsKey,
  );

  useEffect(() => {
    if (!open) {
      skipNextSearchAutoFocusRef.current = false;
      setQuery('');
      setShowOtherModels(false);
      setActiveSubmenu(null);
      setPreviewItemId(null);
      return;
    }
    if (skipNextSearchAutoFocusRef.current) {
      skipNextSearchAutoFocusRef.current = false;
      return;
    }
    const timer = window.setTimeout(() => searchRef.current?.focus(), 10);
    return () => window.clearTimeout(timer);
  }, [open, showOtherModels]);

  useDismissableLayer({
    enabled: open,
    refs: [anchorRef],
    pointerTarget: 'document',
    escapeTarget: 'document',
    onPointerDownOutside: () => setOpen(false),
    onEscapeKeyDown: () => {
      if (activeSubmenu) {
        const closing = activeSubmenu;
        hoverOpenedSubmenuRef.current = null;
        setActiveSubmenu(null);
        const btn =
          closing === 'harness'
            ? harnessBtnRef.current
            : closing === 'effort'
              ? effortBtnRef.current
              : speedBtnRef.current;
        window.requestAnimationFrame(() => btn?.focus());
      } else if (showOtherModels) {
        setShowOtherModels(false);
        setQuery('');
      } else {
        closeAndRestoreFocus();
      }
    },
  });

  const trimmedQuery = query.trim();

  const mainBaseItems = listed.hasPrimarySplit ? listed.primaryItems : listed.otherItems;
  const filteredMainItems = useMemo(
    () => filterModelItems(mainBaseItems, trimmedQuery),
    [mainBaseItems, trimmedQuery],
  );
  const filteredOtherItems = useMemo(
    () =>
      listed.hasPrimarySplit ? filterModelItems(listed.otherItems, trimmedQuery) : [],
    [listed.hasPrimarySplit, listed.otherItems, trimmedQuery],
  );
  const otherGroups = useMemo(
    () => groupItemsByProvider(filteredOtherItems),
    [filteredOtherItems],
  );

  const previewItem = useMemo(() => {
    if (previewItemId) {
      const found = listed.allItems.find((item) => item.id === previewItemId);
      if (found) return found;
    }
    if (showOtherModels && filteredOtherItems[0]) {
      return resolved && filteredOtherItems.some((item) => item.id === resolved.item.id)
        ? resolved.item
        : filteredOtherItems[0];
    }
    return resolved?.item ?? filteredMainItems[0] ?? listed.allItems[0] ?? null;
  }, [previewItemId, listed.allItems, showOtherModels, filteredOtherItems, filteredMainItems, resolved]);

  const commitSelection = (next: ModelSelectionState) => {
    setPlayingCue(null);
    onSelect(next);
  };

  const handleChooseModel = (item: ModelPickerItem) => {
    if (item.offline) return;
    const shouldMoveFocus = showOtherModels || query.trim().length > 0 || document.activeElement === searchRef.current;
    commitSelection(selectionForItem(item));
    setPreviewItemId(item.id);
    setActiveSubmenu(null);
    hoverOpenedSubmenuRef.current = null;
    if (showOtherModels) {
      skipNextSearchAutoFocusRef.current = true;
      setShowOtherModels(false);
    }
    if (query) {
      setQuery('');
    }
    if (shouldMoveFocus) {
      window.requestAnimationFrame(() => {
        const selectedOption = popoverRef.current?.querySelector<HTMLButtonElement>(
          '[role="option"][aria-selected="true"]',
        );
        const fallbackTarget =
          selectedOption ??
          effortBtnRef.current ??
          speedBtnRef.current ??
          harnessBtnRef.current ??
          otherModelsBtnRef.current ??
          popoverRef.current;
        fallbackTarget?.focus();
      });
    }
  };

  const currentSelectionBase = (): ModelSelectionState | null => {
    if (selection) return selection;
    if (!resolved) return null;
    return {
      itemId: resolved.item.id,
      harness: resolved.harness.id,
      effort: resolved.effort,
      speed: resolved.speed,
    };
  };

  const handleSelectHarness = (harnessId: PickerHarnessId) => {
    const base = currentSelectionBase();
    if (!resolved || !base) return;
    commitSelection(switchSelectionHarness(resolved.item, base, harnessId));
  };

  const handleSelectEffort = (nextEffort: string) => {
    const base = currentSelectionBase();
    if (!base) return;
    commitSelection({ ...base, effort: nextEffort });
  };

  const handleSelectSpeed = (nextSpeed: ModelSpeed) => {
    const base = currentSelectionBase();
    if (!base) return;
    commitSelection({ ...base, speed: nextSpeed });
  };

  const renderModelRow = (item: ModelPickerItem, opts?: { showSource?: boolean }) => {
    const isSelected = resolved?.item.id === item.id;
    const isPreviewing = previewItem?.id === item.id && activeSubmenu === null;
    const quota = quotas.get(item.id);
    const rowHarness =
      isSelected && resolved
        ? resolved.harness
        : (item.harnesses.find((h) => h.id === item.defaultHarness) ?? item.harnesses[0]);
    const windowUnverifiedLabel = rowHarness?.contextWindowUnverified
      ? t('modelPicker.windowUnverified')
      : null;
    const secondary = item.offline
      ? item.agentDeviceName
        ? `${item.agentDeviceName} · ${t('newThread.shareTemporarilyOffline')}`
        : t('newThread.shareTemporarilyOffline')
      : opts?.showSource || item.needsDisambiguation
        ? formatLocalizedDisambiguation(item, t) || item.sourceTag || item.description
        : item.description;
    const unavailableNote =
      item.askBeforeUse && homeDeviceName
        ? t('modelPicker.unavailableOn', {
            provider: item.askBeforeUse.providerName,
            device: homeDeviceName,
          })
        : null;
    return (
      <button
        key={item.id}
        type="button"
        role="option"
        aria-selected={isSelected}
        aria-disabled={item.offline || undefined}
        disabled={item.offline}
        className={`nara-model-row${isSelected ? ' is-selected' : ''}${isPreviewing ? ' is-highlighted' : ''}${item.offline ? ' is-offline' : ''}`}
        onMouseEnter={() => {
          setPreviewItemId(item.id);
          setActiveSubmenu(null);
        }}
        onFocus={() => {
          setPreviewItemId(item.id);
        }}
        onClick={() => handleChooseModel(item)}
      >
        <span className="nara-model-row-icon">
          <ModelBrandIcon kind={item.iconKind} size={15} />
        </span>
        <span className="nara-model-row-body">
          <span className="nara-model-row-title">{item.displayName}</span>
          {secondary && <span className="nara-model-row-desc">{secondary}</span>}
          {unavailableNote && (
            <span className="nara-model-row-desc is-wrapping">{unavailableNote}</span>
          )}
        </span>
        <span className="nara-model-row-trailing">
          {item.offline && (
            <span className="nara-model-offline-tag">
              {t('newThread.shareTemporarilyOffline')}
            </span>
          )}
          {quota && <ModelQuotaMeter quota={quota} nowMs={quotaNowMs} />}
          {item.section === 'antigravity' && (
            <span
              className="nara-model-source-chip"
              title={
                item.agentDeviceName
                  ? `${ANTIGRAVITY_HARNESS_NAME} · ${item.agentDeviceName}`
                  : ANTIGRAVITY_HARNESS_NAME
              }
            >
              <AntigravityBadgeIcon size={13} />
            </span>
          )}
          {windowUnverifiedLabel && <WindowUnverifiedHint label={windowUnverifiedLabel} size={13} />}
          {isSelected && <Check size={14} className="nara-popover-check" aria-hidden="true" />}
        </span>
      </button>
    );
  };

  const resolvedQuota = resolved ? (quotas.get(resolved.item.id) ?? null) : null;
  const resolvedWindowUnverifiedLabel = resolved?.harness.contextWindowUnverified
    ? t('modelPicker.windowUnverified')
    : null;
  const canSwitchHarness = Boolean(resolved && resolved.item.harnesses.length > 1);
  const hasEffortOptions = Boolean(resolved && resolved.harness.efforts.length > 0);
  const hasSpeedOptions = Boolean(resolved && resolved.harness.supportsFastMode);
  const speedChoices: ModelSpeed[] = resolved?.harness.supportsUltrafastMode
    ? [false, true, 'ultrafast']
    : [false, true];
  const hasOtherModelsRow = listed.hasPrimarySplit && listed.otherItems.length > 0;
  const activeOtherLabel =
    resolved && resolved.item.section === 'other' ? resolved.item.displayName : null;

  const submenuTitle =
    activeSubmenu === 'harness'
      ? t('newThread.optionHarness')
      : activeSubmenu === 'effort'
        ? t('newThread.optionEffort')
        : activeSubmenu === 'speed'
          ? t('newThread.optionSpeed')
          : '';

  const renderSubmenuChoices = (submenu: Exclude<ActiveSubmenu, null>) => {
    if (!resolved) return null;
    if (submenu === 'harness') {
      return resolved.item.harnesses.map((h) => {
        const selected = resolved.harness.id === h.id;
        return (
          <button
            key={h.id}
            type="button"
            className={`nara-model-subrow${selected ? ' is-selected' : ''}`}
            onClick={() => handleSelectHarness(h.id)}
          >
            <span className="nara-model-subrow-label">
              <span>{h.label}</span>
              {h.contextWindowUnverified && (
                <WindowUnverifiedHint label={t('modelPicker.windowUnverified')} size={12} />
              )}
            </span>
            {selected && <Check size={14} className="nara-popover-check" aria-hidden="true" />}
          </button>
        );
      });
    }
    if (submenu === 'effort') {
      return orderEffortsForDisplay(resolved.harness.efforts).map((level) => {
        const selected = resolved.effort === level;
        return (
          <button
            key={level}
            type="button"
            className={`nara-model-subrow${selected ? ' is-selected' : ''}`}
            onClick={() => handleSelectEffort(level)}
          >
            <span>{effortLabel(level, t)}</span>
            {selected && <Check size={14} className="nara-popover-check" aria-hidden="true" />}
          </button>
        );
      });
    }
    return speedChoices.map((mode) => {
      const selected = resolved.speed === mode;
      return (
        <button
          key={String(mode)}
          type="button"
          className={`nara-model-subrow${selected ? ' is-selected' : ''}`}
          onClick={() => handleSelectSpeed(mode)}
        >
          <span className="nara-model-subrow-label">
            <ModelSpeedIcon mode={mode} size={14} />
            <span>{speedLabel(mode, t)}</span>
          </span>
          {selected && <Check size={14} className="nara-popover-check" aria-hidden="true" />}
        </button>
      );
    });
  };

  const renderDetailCard = () => {
    if (activeSubmenu && resolved) {
      return (
        <div className="nara-model-detail-card nara-model-detail-submenu" role="menu">
          <div className="nara-model-detail-subhead">{submenuTitle}</div>
          <div className="nara-model-detail-sublist">{renderSubmenuChoices(activeSubmenu)}</div>
        </div>
      );
    }

    if (!previewItem) return null;
    const isPreviewSelected = resolved?.item.id === previewItem.id;
    const activeHarness =
      isPreviewSelected && resolved
        ? resolved.harness
        : previewItem.harnesses.find((h) => h.id === previewItem.defaultHarness) ??
          previewItem.harnesses[0];
    const activeEffort =
      isPreviewSelected && resolved ? resolved.effort : previewItem.defaultEffort;
    const activeSpeed =
      isPreviewSelected && resolved ? resolved.speed : previewItem.defaultSpeed;
    const servedText = previewItem.agentDeviceName
      ? t('newThread.modelServedOnDevice', {
          provider: previewItem.providerName,
          device: previewItem.agentDeviceName,
        })
      : t('newThread.modelServedBy', { provider: previewItem.providerName });
    const previewQuota = quotas.get(previewItem.id) ?? null;

    return (
      <div className="nara-model-detail-card">
        <div className="nara-model-detail-head">
          <span className="nara-model-detail-icon">
            <ModelBrandIcon kind={previewItem.iconKind} size={16} />
          </span>
          <span className="nara-model-detail-title">{previewItem.displayName}</span>
        </div>
        {previewItem.description && (
          <p className="nara-model-detail-desc">{previewItem.description}</p>
        )}
        <div className="nara-model-detail-meta">
          <span>{servedText}</span>
        </div>
        <div className="nara-model-detail-chips">
          {activeHarness && <span className="nara-model-detail-chip">{activeHarness.label}</span>}
          {activeEffort && (
            <span className="nara-model-detail-chip">{effortLabel(activeEffort, t)}</span>
          )}
          {activeSpeed !== false && (
            <span className="nara-model-detail-chip">
              <ModelSpeedIcon mode={activeSpeed} size={11} />
              <span>{speedLabel(activeSpeed, t)}</span>
            </span>
          )}
          {activeHarness?.contextWindowUnverified && (
            <span className="nara-model-detail-chip nara-model-detail-chip-muted">
              <CircleAlert size={11} aria-hidden="true" />
              <span>{t('modelPicker.windowUnverified')}</span>
            </span>
          )}
        </div>
        {previewQuota && <ModelQuotaDetail quota={previewQuota} nowMs={quotaNowMs} />}
      </div>
    );
  };

  const displayName = resolved
    ? resolved.item.displayName
    : fallbackDisplay
      ? fallbackDisplay.displayName
      : loading || hasModels
        ? t('newThread.modelTitle')
        : t('newThread.noAvailableModel');
  const displayIconKind: ModelIconKind =
    resolved?.item.iconKind ?? fallbackDisplay?.iconKind ?? 'other';
  const displayEffort = resolved
    ? resolved.harness.efforts.length > 0
      ? resolved.effort
      : ''
    : (fallbackDisplay?.effort ?? '');
  const displaySpeed: ModelSpeed = resolved
    ? resolved.speed
    : (fallbackDisplay?.speed ?? false);
  const hasDisplayModel = Boolean(resolved || fallbackDisplay);
  const displayEffortText = displayEffort ? effortLabel(displayEffort, t) : '';
  const cueEffort = Boolean(hasDisplayModel && playingCue?.effort && displayEffortText);
  const cueSpeed = Boolean(hasDisplayModel && playingCue?.speed && displaySpeed !== false);
  // If only a badge that disappeared changed (e.g. Fast -> Standard), fall back to spotlighting
  // the model name so the swap is still surfaced instead of silently dropped.
  const cueFallbackToModel = Boolean(
    hasDisplayModel && playingCue && !playingCue.model && !cueEffort && !cueSpeed,
  );
  const cueModel = Boolean(hasDisplayModel && (playingCue?.model || cueFallbackToModel));
  const cueTextScope: 'none' | 'model' | 'effort' | 'both' =
    cueModel && cueEffort
      ? 'both'
      : cueModel
        ? 'model'
        : cueEffort
          ? 'effort'
          : 'none';
  const handleCueAnimationEnd = (e: React.AnimationEvent<HTMLElement>) => {
    if (
      e.animationName === 'nara-model-pill-cue-beam' ||
      e.animationName === 'nara-model-pill-cue-fade' ||
      (cueTextScope === 'none' && e.animationName === 'nara-model-pill-cue-speed')
    ) {
      setPlayingCue(null);
    }
  };

  const formatModelSummary = (
    name: string,
    effort: string,
    speed: ModelSpeed,
  ): string => {
    const parts = [name];
    if (effort) parts.push(effortLabel(effort, t));
    if (speed !== false) parts.push(speedLabel(speed, t));
    return parts.join(' · ');
  };

  const targetSummary = hasDisplayModel
    ? formatModelSummary(displayName, displayEffort, displaySpeed)
    : t('newThread.modelTitle');
  const committedSummary = committedDisplay
    ? formatModelSummary(
        committedDisplay.displayName,
        committedDisplay.effort ?? '',
        committedDisplay.speed ?? false,
      )
    : null;
  const showPreparationBadge =
    !switching && (preparationStatus === 'preparing' || preparationStatus === 'failed');
  const preparationLabel =
    preparationStatus === 'preparing'
      ? t('thread.modelSwitchPreparing')
      : preparationStatus === 'failed'
        ? t('thread.modelSwitchFailed')
        : null;

  const pillTooltipLines: string[] = [];
  if (disabled && disabledTitle) {
    pillTooltipLines.push(disabledTitle);
  } else if (committedSummary || showPreparationBadge) {
    if (committedSummary) {
      pillTooltipLines.push(t('thread.modelSwitchCurrent', { model: committedSummary }));
    }
    if (hasDisplayModel) {
      pillTooltipLines.push(t('thread.modelSwitchTarget', { model: targetSummary }));
    }
    if (preparationLabel) {
      pillTooltipLines.push(
        preparationStatus === 'failed' && preparationError
          ? `${preparationLabel}: ${preparationError}`
          : preparationLabel,
      );
    }
  } else {
    pillTooltipLines.push(targetSummary);
  }
  const pillTitle = pillTooltipLines.join('\n');
  const pillAriaLabel = hasDisplayModel || committedSummary
    ? `${t('newThread.modelLabel')}: ${pillTooltipLines.join(' · ')}`
    : t('newThread.modelLabel');

  return (
    <div className="nara-composer-picker-anchor nara-model-picker-anchor" ref={anchorRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`nara-composer-pill nara-model-pill${open ? ' is-open' : ''}${!hasDisplayModel ? ' is-muted' : ''}${showPreparationBadge ? ' has-status' : ''}${preparationStatus === 'failed' && !switching ? ' is-preparation-failed' : ''}`}
        disabled={disabled || (!hasModels && !loading)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-busy={switching || preparationStatus === 'preparing' || undefined}
        aria-label={pillAriaLabel}
        title={pillTitle}
        onClick={() => {
          if (!hasModels) return;
          setOpen(!open);
        }}
      >
        {showPreparationBadge && preparationLabel && (
          <span
            className={`nara-model-pill-status${preparationStatus === 'failed' ? ' is-failed' : ''}`}
            role="status"
          >
            {preparationStatus === 'preparing' ? (
              <Spinner size={12} className="nara-model-pill-status-icon" />
            ) : (
              <CircleAlert size={12} className="nara-model-pill-status-icon" aria-hidden="true" />
            )}
            <span>{preparationLabel}</span>
          </span>
        )}
        {switching || (loading && !hasDisplayModel) ? (
          <Spinner size={14} className="nara-composer-pill-icon" />
        ) : (
          <span className="nara-composer-pill-icon">
            <ModelBrandIcon kind={displayIconKind} size={14} />
          </span>
        )}
        <span
          key={`text-${cueEpoch}`}
          className={`nara-model-pill-text-group${cueTextScope === 'both' ? ' is-cued' : ''}`}
        >
          <span
            className={`nara-model-pill-segment nara-model-pill-name-segment${cueTextScope === 'model' ? ' is-cued' : ''}`}
          >
            <span className="nara-composer-pill-label">{displayName}</span>
            {cueTextScope === 'model' && playingCue && (
              <span
                key={playingCue.id}
                className="nara-model-pill-cue-beam"
                data-cue-target="model"
                aria-hidden="true"
                onAnimationEnd={handleCueAnimationEnd}
              >
                <span className="nara-model-pill-cue-beam-inner">
                  <span className="nara-composer-pill-label">{displayName}</span>
                </span>
              </span>
            )}
          </span>
          {displayEffortText && (
            <span
              className={`nara-model-pill-segment nara-model-pill-effort-segment${cueTextScope === 'effort' ? ' is-cued' : ''}`}
            >
              <span className="nara-model-pill-effort" aria-hidden="true">
                {displayEffortText}
              </span>
              {cueTextScope === 'effort' && playingCue && (
                <span
                  key={playingCue.id}
                  className="nara-model-pill-cue-beam"
                  data-cue-target="effort"
                  aria-hidden="true"
                  onAnimationEnd={handleCueAnimationEnd}
                >
                  <span className="nara-model-pill-cue-beam-inner">
                    <span className="nara-model-pill-effort">{displayEffortText}</span>
                  </span>
                </span>
              )}
            </span>
          )}
          {cueTextScope === 'both' && playingCue && (
            <span
              key={playingCue.id}
              className="nara-model-pill-cue-beam is-wide"
              data-cue-target="both"
              aria-hidden="true"
              onAnimationEnd={handleCueAnimationEnd}
            >
              <span className="nara-model-pill-cue-beam-inner is-group">
                <span className="nara-composer-pill-label">{displayName}</span>
                {displayEffortText && (
                  <span className="nara-model-pill-effort">{displayEffortText}</span>
                )}
              </span>
            </span>
          )}
        </span>
        {displaySpeed !== false && (
          <span
            key={`speed-${cueEpoch}`}
            className={`nara-model-pill-speed${displaySpeed === 'ultrafast' ? ' is-ultrafast' : ''}${cueSpeed ? ' is-cued' : ''}`}
            data-cue-target={cueSpeed ? 'speed' : undefined}
            aria-hidden="true"
            onAnimationEnd={cueSpeed ? handleCueAnimationEnd : undefined}
          >
            <ModelSpeedIcon mode={displaySpeed} size={13} />
          </span>
        )}
      </button>

      {open && hasModels && (
        <div
          ref={popoverRef}
          tabIndex={-1}
          className={`nara-composer-popover nara-model-popover${openUpward ? ' is-upward' : ''}${compact ? ' is-compact' : ''}`}
          style={popoverStyle}
          role="dialog"
          aria-label={t('newThread.modelTitle')}
        >
          {showOtherModels ? (
            <div className="nara-model-subview-head">
              <button
                type="button"
                className="nara-model-back-btn"
                onClick={() => {
                  setShowOtherModels(false);
                  setQuery('');
                  setPreviewItemId(null);
                }}
              >
                <ChevronLeft size={14} aria-hidden="true" />
                <span>{t('newThread.otherModels')}</span>
              </button>
            </div>
          ) : null}

          <div className="nara-popover-search-wrap">
            <input
              ref={searchRef}
              type="text"
              className="nara-popover-search-input"
              placeholder={
                showOtherModels
                  ? t('newThread.otherModelsSearchPlaceholder')
                  : t('newThread.modelSearchPlaceholder')
              }
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActiveSubmenu(null);
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === 'Enter') {
                  if (e.repeat) {
                    e.preventDefault();
                    return;
                  }
                  const first = showOtherModels
                    ? filteredOtherItems.find((item) => !item.offline)
                    : (filteredMainItems.find((item) => !item.offline) ??
                        filteredOtherItems.find((item) => !item.offline));
                  if (first) {
                    e.preventDefault();
                    handleChooseModel(first);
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

          <div className="nara-model-body">
            <div className="nara-model-left">
              {showOtherModels ? (
                <div className="nara-model-list nara-model-list-tall" role="listbox">
                  {otherGroups.length === 0 ? (
                    <div className="nara-popover-empty">{t('newThread.noMatchingModels')}</div>
                  ) : (
                    otherGroups.map((group) => (
                      <div key={group.key} className="nara-model-group">
                        <div className="nara-popover-section-label">{group.label}</div>
                        {group.items.map((item) =>
                          renderModelRow(item, { showSource: trimmedQuery.length > 0 }),
                        )}
                      </div>
                    ))
                  )}
                </div>
              ) : (
                <>
                  <div className="nara-model-list" role="listbox">
                    {filteredMainItems.length === 0 && filteredOtherItems.length === 0 ? (
                      <div className="nara-popover-empty">{t('newThread.noMatchingModels')}</div>
                    ) : (
                      <>
                        {filteredMainItems.map((item) =>
                          renderModelRow(item, {
                            showSource:
                              trimmedQuery.length > 0 || !listed.hasPrimarySplit,
                          }),
                        )}
                        {trimmedQuery && filteredOtherItems.length > 0 && (
                          <div className="nara-model-group">
                            <div className="nara-popover-section-label">
                              {t('newThread.otherModels')}
                            </div>
                            {filteredOtherItems.map((item) =>
                              renderModelRow(item, { showSource: true }),
                            )}
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  {!trimmedQuery && resolvedQuota && (
                    <div className="nara-model-quota-inline">
                      <ModelQuotaDetail quota={resolvedQuota} nowMs={quotaNowMs} />
                    </div>
                  )}

                  {!trimmedQuery && (resolved || hasOtherModelsRow) && (
                    <>
                      <div className="nara-model-divider" />
                      <div className="nara-model-options">
                        {resolved && (
                          <div className="nara-model-option-wrap">
                            {canSwitchHarness ? (
                              <button
                                ref={harnessBtnRef}
                                type="button"
                                className={`nara-model-option-row${activeSubmenu === 'harness' ? ' is-active' : ''}`}
                                aria-expanded={activeSubmenu === 'harness'}
                                onPointerEnter={(e) => openSubmenuOnHover('harness', e.pointerType)}
                                onClick={() => toggleSubmenuOnClick('harness')}
                              >
                                <span className="nara-model-option-head">
                                  <span className="nara-model-option-label">
                                    {t('newThread.optionHarness')}
                                  </span>
                                  {resolvedWindowUnverifiedLabel && (
                                    <span className="nara-model-option-sub">
                                      {resolvedWindowUnverifiedLabel}
                                    </span>
                                  )}
                                </span>
                                <span className="nara-model-option-value">
                                  <span>{resolved.harness.label}</span>
                                  {resolvedWindowUnverifiedLabel && (
                                    <WindowUnverifiedHint
                                      label={resolvedWindowUnverifiedLabel}
                                      size={12}
                                      decorative
                                    />
                                  )}
                                  <ChevronRight size={13} aria-hidden="true" />
                                </span>
                              </button>
                            ) : (
                              <div
                                className="nara-model-option-row is-static"
                                onMouseEnter={() => setActiveSubmenu(null)}
                              >
                                <span className="nara-model-option-head">
                                  <span className="nara-model-option-label">
                                    {t('newThread.optionHarness')}
                                  </span>
                                  {resolvedWindowUnverifiedLabel && (
                                    <span className="nara-model-option-sub">
                                      {resolvedWindowUnverifiedLabel}
                                    </span>
                                  )}
                                </span>
                                <span className="nara-model-option-value">
                                  <span>{resolved.harness.label}</span>
                                  {resolvedWindowUnverifiedLabel && (
                                    <WindowUnverifiedHint
                                      label={resolvedWindowUnverifiedLabel}
                                      size={12}
                                      decorative
                                    />
                                  )}
                                </span>
                              </div>
                            )}
                            {activeSubmenu === 'harness' && (
                              <div className="nara-model-inline-submenu" role="menu">
                                {renderSubmenuChoices('harness')}
                              </div>
                            )}
                          </div>
                        )}

                        {resolved && hasEffortOptions && (
                          <div className="nara-model-option-wrap">
                            <button
                              ref={effortBtnRef}
                              type="button"
                              className={`nara-model-option-row${activeSubmenu === 'effort' ? ' is-active' : ''}`}
                              aria-expanded={activeSubmenu === 'effort'}
                              onPointerEnter={(e) => openSubmenuOnHover('effort', e.pointerType)}
                              onClick={() => toggleSubmenuOnClick('effort')}
                            >
                              <span className="nara-model-option-label">
                                {t('newThread.optionEffort')}
                              </span>
                              <span className="nara-model-option-value">
                                <span>{effortLabel(resolved.effort, t)}</span>
                                <ChevronRight size={13} aria-hidden="true" />
                              </span>
                            </button>
                            {activeSubmenu === 'effort' && (
                              <div className="nara-model-inline-submenu" role="menu">
                                {renderSubmenuChoices('effort')}
                              </div>
                            )}
                          </div>
                        )}

                        {resolved && hasSpeedOptions && (
                          <div className="nara-model-option-wrap">
                            <button
                              ref={speedBtnRef}
                              type="button"
                              className={`nara-model-option-row${activeSubmenu === 'speed' ? ' is-active' : ''}`}
                              aria-expanded={activeSubmenu === 'speed'}
                              onPointerEnter={(e) => openSubmenuOnHover('speed', e.pointerType)}
                              onClick={() => toggleSubmenuOnClick('speed')}
                            >
                              <span className="nara-model-option-label">
                                {t('newThread.optionSpeed')}
                              </span>
                              <span className="nara-model-option-value">
                                <span>{speedLabel(resolved.speed, t)}</span>
                                {resolved.speed !== false && (
                                  <ModelSpeedIcon mode={resolved.speed} size={13} />
                                )}
                                <ChevronRight size={13} aria-hidden="true" />
                              </span>
                            </button>
                            {activeSubmenu === 'speed' && (
                              <div className="nara-model-inline-submenu" role="menu">
                                {renderSubmenuChoices('speed')}
                              </div>
                            )}
                          </div>
                        )}

                        {hasOtherModelsRow && (
                          <button
                            ref={otherModelsBtnRef}
                            type="button"
                            className="nara-model-option-row"
                            onMouseEnter={() => setActiveSubmenu(null)}
                            onClick={() => {
                              setActiveSubmenu(null);
                              setQuery('');
                              setPreviewItemId(null);
                              setShowOtherModels(true);
                            }}
                          >
                            <span className="nara-model-option-label">
                              {t('newThread.otherModels')}
                            </span>
                            <span className="nara-model-option-value">
                              {activeOtherLabel && (
                                <span className="nara-model-other-active">{activeOtherLabel}</span>
                              )}
                              <ChevronRight size={13} aria-hidden="true" />
                            </span>
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </>
              )}
            </div>

            <div className="nara-model-right">{renderDetailCard()}</div>
          </div>
        </div>
      )}
    </div>
  );
}
