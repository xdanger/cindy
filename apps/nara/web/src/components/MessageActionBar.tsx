import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Ellipsis, Link2, Split, Trash2 } from 'lucide-react';
import {
  messageCostParts,
  type UsageCostMoney,
} from '@cindy/maker-shared/usage-cost-details';
import { formatCompactTokens } from '@cindy/maker-shared/usage-format';
import { useI18n, type MessageKey, type SupportedLocale } from '../i18n';
import {
  computeContextMenuPosition,
  copyTextToClipboard,
  type Point,
} from '../threadContextMenuModel';
import {
  normalizeVideoSettlementDisplays,
  type TranscriptTurnUsage,
} from '../transcriptModel';
import { turnOutputRate } from '../liveGeneration';
import { useMinuteClock } from '../useMinuteClock';
import { Spinner } from './Spinner';
import { useDismissableLayer } from './useDismissableLayer';

export function formatTurnCostMoney(money: UsageCostMoney): string {
  const symbol = money.currency === 'CNY' ? '¥' : '$';
  const amount = money.amount;
  if (!Number.isFinite(amount) || amount <= 0) return `${symbol}0.00`;
  if (amount < 0.01) return `<${symbol}0.01`;
  if (amount < 1) return `${symbol}${amount.toFixed(2)}`;
  if (amount < 10) return `${symbol}${amount.toFixed(2)}`;
  return `${symbol}${amount.toFixed(2)}`;
}

export function formatRelativeMessageTime(
  timestampMs: number,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
  tp: (
    count: number,
    oneKey: MessageKey,
    otherKey: MessageKey,
    params?: Record<string, string | number>,
  ) => string,
  nowMs = Date.now(),
): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 45) return t('messageActionBar.relative.justNow');
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    const mins = Math.max(1, diffMin);
    return tp(
      mins,
      'messageActionBar.relative.minutesAgoOne',
      'messageActionBar.relative.minutesAgoOther',
    );
  }
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) {
    return tp(
      diffHours,
      'messageActionBar.relative.hoursAgoOne',
      'messageActionBar.relative.hoursAgoOther',
    );
  }
  const diffDays = Math.floor(diffHours / 24);
  return tp(
    diffDays,
    'messageActionBar.relative.daysAgoOne',
    'messageActionBar.relative.daysAgoOther',
  );
}

export function formatAbsoluteMessageTime(timestampMs: number, locale: SupportedLocale): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(timestampMs));
  } catch {
    return new Date(timestampMs).toLocaleString();
  }
}

export function buildUsageDisplay(
  usage: TranscriptTurnUsage | undefined,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
): { label: string; tooltip: string } | null {
  if (!usage) return null;

  const tooltipLines: string[] = [];
  if (usage.inputTokens !== undefined) {
    tooltipLines.push(`${t('messageActionBar.usage.input')}: ${formatCompactTokens(usage.inputTokens)}`);
  }
  if (usage.outputTokens !== undefined) {
    tooltipLines.push(`${t('messageActionBar.usage.output')}: ${formatCompactTokens(usage.outputTokens)}`);
  }
  if (usage.cacheReadTokens !== undefined && usage.cacheReadTokens > 0) {
    tooltipLines.push(
      `${t('messageActionBar.usage.cacheRead')}: ${formatCompactTokens(usage.cacheReadTokens)}`,
    );
  }
  if (usage.totalTokens !== undefined && usage.totalTokens > 0) {
    tooltipLines.push(`${t('messageActionBar.usage.total')}: ${formatCompactTokens(usage.totalTokens)}`);
  }
  const outputRate = usage.aggregated ? null : turnOutputRate(usage.rawDetails);
  if (outputRate) {
    tooltipLines.push(`${t('messageActionBar.usage.speed')}: ${t('thread.liveRate.rate', { rate: outputRate })}`);
  }

  if (usage.money && usage.money.amount > 0) {
    const moneyInput: UsageCostMoney = usage.isEstimate
      ? { ...usage.money, kind: 'value-estimate' }
      : usage.money;
    const parts = messageCostParts(moneyInput, usage.rawDetails);
    const segments = [
      ...parts.conversation.map((money) =>
        money.kind === 'value-estimate'
          ? t('messageActionBar.turnCostEstimatedValue', { cost: formatTurnCostMoney(money) })
          : formatTurnCostMoney(money),
      ),
      ...parts.additional.map(formatTurnCostMoney),
    ];
    const label = segments.join(' + ');
    if (label) {
      const header = t(
        usage.isEstimate ? 'messageActionBar.turnCostEstimated' : 'messageActionBar.turnCost',
      );
      const tooltip = tooltipLines.length > 0 ? `${header}\n${tooltipLines.join('\n')}` : header;
      return { label, tooltip };
    }
  }

  if (usage.totalTokens && usage.totalTokens > 0) {
    const label = t('messageActionBar.turnTokens', {
      tokens: formatCompactTokens(usage.totalTokens),
    });
    const tooltip = tooltipLines.length > 0 ? tooltipLines.join('\n') : label;
    return { label, tooltip };
  }

  return null;
}

export function buildVideoSettlementDisplay(
  usage: TranscriptTurnUsage | undefined,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
): { label: string; tooltip: string; isPending: boolean } | null {
  const settlements = normalizeVideoSettlementDisplays(usage?.rawDetails?.videoSettlements);
  if (!settlements) return null;
  const isPending = settlements.some((item) => item.state === 'pending');
  const lines = settlements.map((item) =>
    item.state === 'pending'
      ? t('messageActionBar.videoSettlementPending')
      : t('messageActionBar.videoSettlementCharged', {
          cost: `${item.currency === 'CNY' ? '¥' : '$'}${item.chargedAmount}`,
        }),
  );
  const label =
    settlements.length === 1
      ? lines[0]!
      : isPending
        ? t('messageActionBar.videoSettlementPending')
        : t('messageActionBar.videoSettlementComplete');
  const tooltip = settlements.map((item, index) => `${item.model}: ${lines[index]}`).join('\n');
  return { label, tooltip, isPending };
}

export interface MessageActionBarProps {
  align: 'left' | 'right';
  copyText: string;
  copyLinkText?: string;
  createdAtMs?: number;
  usage?: TranscriptTurnUsage;
  alwaysVisible?: boolean;
  executorOnline: boolean;
  deleteBlocked?: boolean;
  forking?: boolean;
  onFork?: () => void;
  onDelete?: () => void;
  onCopiedLink?: (ok: boolean) => void;
}

/** Subscribes to the shared clock only while a timestamp is shown; formats against live wall time. */
function MessageRelativeTime({ createdAtMs, leading }: { createdAtMs: number; leading: boolean }) {
  const { locale, t, tp } = useI18n();
  useMinuteClock();
  const absTime = useMemo(() => formatAbsoluteMessageTime(createdAtMs, locale), [createdAtMs, locale]);
  return (
    <time
      className={`nara-msg-action-meta ${leading ? 'is-leading' : ''}`}
      dateTime={new Date(createdAtMs).toISOString()}
      title={absTime}
    >
      {formatRelativeMessageTime(createdAtMs, t, tp)}
    </time>
  );
}

export function MessageActionBar({
  align,
  copyText,
  copyLinkText,
  createdAtMs,
  usage,
  alwaysVisible = false,
  executorOnline,
  deleteBlocked = false,
  forking = false,
  onFork,
  onDelete,
  onCopiedLink,
}: MessageActionBarProps) {
  const { locale, t, tp } = useI18n();
  const [copied, setCopied] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuCoords, setMenuCoords] = useState<Point | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useLayoutEffect(() => {
    if (!menuOpen) {
      setMenuCoords(null);
      return;
    }
    const trigger = moreBtnRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    const tRect = trigger.getBoundingClientRect();
    const mRect = menu.getBoundingClientRect();
    const anchorX = align === 'right' ? tRect.right - mRect.width : tRect.left;
    const belowY = tRect.bottom + 4;
    const fitsBelow = belowY + mRect.height + 8 <= window.innerHeight;
    const anchorY = fitsBelow ? belowY : Math.max(8, tRect.top - mRect.height - 4);
    setMenuCoords(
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
    refs: [menuRef, moreBtnRef],
    pointerCapture: true,
    onPointerDownOutside: () => setMenuOpen(false),
    onEscapeKeyDown: () => {
      setMenuOpen(false);
      moreBtnRef.current?.focus();
    },
  });

  useEffect(() => {
    if (!menuOpen) return;
    const onClose = () => setMenuOpen(false);
    window.addEventListener('scroll', onClose, true);
    window.addEventListener('resize', onClose);
    window.addEventListener('blur', onClose);
    return () => {
      window.removeEventListener('scroll', onClose, true);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('blur', onClose);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen || !menuCoords) return;
    const first = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
    first?.focus();
  }, [menuOpen, menuCoords]);

  const handleCopy = useCallback(async () => {
    const ok = await copyTextToClipboard(copyText);
    if (!ok) return;
    setCopied(true);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 1800);
  }, [copyText]);

  const handleCopyLink = useCallback(async () => {
    if (!copyLinkText) return;
    setMenuOpen(false);
    const ok = await copyTextToClipboard(copyLinkText);
    onCopiedLink?.(ok);
  }, [copyLinkText, onCopiedLink]);

  const handleMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = [
      ...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
    ];
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      items[(idx + 1) % items.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      items[(idx - 1 + items.length) % items.length]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  const usageDisplay = useMemo(
    () => (align === 'left' ? buildUsageDisplay(usage, t) : null),
    [align, usage, t],
  );
  const videoSettlementDisplay = useMemo(
    () => (align === 'left' ? buildVideoSettlementDisplay(usage, t) : null),
    [align, usage, t],
  );

  const hasMoreItems = Boolean(copyLinkText || onDelete);

  const copyBtn = (
    <button
      key="copy"
      type="button"
      className="nara-msg-action-btn"
      data-tooltip={copied ? t('messageActionBar.copied') : t('messageActionBar.copy')}
      aria-label={t('messageActionBar.copy')}
      onClick={(e) => {
        e.stopPropagation();
        void handleCopy();
      }}
    >
      {copied ? <Check size={14} strokeWidth={2} /> : <Copy size={14} strokeWidth={2} />}
    </button>
  );

  const forkBtn = onFork ? (
    <button
      key="fork"
      type="button"
      className="nara-msg-action-btn"
      data-tooltip={!forking ? t('messageActionBar.fork') : undefined}
      aria-label={t('messageActionBar.fork')}
      disabled={!executorOnline || forking}
      onClick={(e) => {
        e.stopPropagation();
        onFork();
      }}
    >
      {forking ? (
        <Spinner size={14} strokeWidth={2} />
      ) : (
        <Split size={14} strokeWidth={2} />
      )}
    </button>
  ) : null;

  const moreBtn = hasMoreItems ? (
    <button
      key="more"
      ref={moreBtnRef}
      type="button"
      className={`nara-msg-action-btn ${menuOpen ? 'open' : ''}`}
      data-tooltip={!menuOpen ? t('messageActionBar.moreActions') : undefined}
      aria-label={t('messageActionBar.moreActions')}
      aria-haspopup="menu"
      aria-expanded={menuOpen}
      onClick={(e) => {
        e.stopPropagation();
        setMenuOpen((v) => !v);
      }}
    >
      <Ellipsis size={14} strokeWidth={2} />
    </button>
  ) : null;

  const timeEl =
    createdAtMs !== undefined ? (
      <MessageRelativeTime key="time" createdAtMs={createdAtMs} leading={align === 'right'} />
    ) : null;

  const usageEl = usageDisplay ? (
    <span key="usage" className="nara-msg-action-meta is-usage" title={usageDisplay.tooltip}>
      {usageDisplay.label}
    </span>
  ) : null;

  const videoSettlementEl = videoSettlementDisplay ? (
    <span
      key="video-settlement"
      className={`nara-msg-action-meta is-usage${videoSettlementDisplay.isPending ? ' is-settlement-pending' : ''}`}
      data-video-settlement={videoSettlementDisplay.isPending ? 'pending' : 'complete'}
      title={videoSettlementDisplay.tooltip}
    >
      {videoSettlementDisplay.isPending && (
        <span className="nara-video-settlement-dot" aria-hidden="true" />
      )}
      {videoSettlementDisplay.label}
    </span>
  ) : null;

  return (
    <div
      className={`nara-msg-action-bar align-${align} ${alwaysVisible ? 'always-visible' : ''} ${menuOpen || forking ? 'is-active' : ''}`}
      data-message-action-bar=""
    >
      {align === 'left' ? (
        <>
          {copyBtn}
          {forkBtn}
          {moreBtn}
          {timeEl}
          {usageEl}
          {videoSettlementEl}
        </>
      ) : (
        <>
          {timeEl}
          {copyBtn}
          {forkBtn}
          {moreBtn}
        </>
      )}

      {menuOpen &&
        hasMoreItems &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            tabIndex={-1}
            aria-label={t('messageActionBar.moreActions')}
            className="nara-ctx-menu nara-msg-more-menu"
            style={{
              left: menuCoords?.x ?? 0,
              top: menuCoords?.y ?? 0,
              visibility: menuCoords ? 'visible' : 'hidden',
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            onKeyDown={handleMenuKeyDown}
          >
            {copyLinkText && (
              <button
                type="button"
                role="menuitem"
                className="nara-ctx-item"
                onClick={() => void handleCopyLink()}
              >
                <span className="nara-ctx-icon">
                  <Link2 size={14} />
                </span>
                <span className="nara-ctx-label">{t('messageActionBar.copyLink')}</span>
              </button>
            )}
            {copyLinkText && onDelete && <div className="nara-ctx-divider" />}
            {onDelete && (
              <button
                type="button"
                role="menuitem"
                className="nara-ctx-item danger"
                disabled={!executorOnline || deleteBlocked}
                title={deleteBlocked ? t('messageActionBar.deleteBusy') : undefined}
                onClick={() => {
                  setMenuOpen(false);
                  onDelete();
                }}
              >
                <span className="nara-ctx-icon">
                  <Trash2 size={14} />
                </span>
                <span className="nara-ctx-label">{t('messageActionBar.delete')}</span>
              </button>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
