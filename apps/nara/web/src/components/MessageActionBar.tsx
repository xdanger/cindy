import {handleMenuKeyDown} from './menuNavigation';
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Ellipsis, Link2, PencilLine, Split, TextQuote, Trash2, Undo2 } from 'lucide-react';
import {
  messageCostParts,
  type UsageCostMoney,
} from '@cindy/maker-shared/usage-cost-details';
import { formatCompactTokens } from '@cindy/maker-shared/usage-format';
import { useI18n, type MessageKey, type SupportedLocale } from '../i18n';
import { copyTextToClipboard } from '../threadContextMenuModel';
import {
  normalizeVideoSettlementDisplays,
  type TranscriptTurnUsage,
} from '../transcriptModel';
import { turnOutputRate } from '../liveGeneration';
import {
  MessageToolsContext,
  resolveMessageToolActions,
  type MessageSubject,
} from '../messageTools/messageTools';
import { useMinuteClock } from '../useMinuteClock';
import { Spinner } from './Spinner';
import { useAnchoredMenu } from './useAnchoredMenu';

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
  subject?: Omit<MessageSubject, 'text'>;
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
  subject,
}: MessageActionBarProps) {
  const extra = resolveMessageToolActions(
    useContext(MessageToolsContext),
    subject && { ...subject, text: copyText },
  );
  const { locale, t, tp } = useI18n();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const {
    menuOpen,
    setMenuOpen,
    triggerRef: moreBtnRef,
    menuRef,
    menuStyle,
  } = useAnchoredMenu(align);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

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
  }, [copyLinkText, onCopiedLink, setMenuOpen]);

  const usageDisplay = useMemo(
    () => (align === 'left' ? buildUsageDisplay(usage, t) : null),
    [align, usage, t],
  );
  const videoSettlementDisplay = useMemo(
    () => (align === 'left' ? buildVideoSettlementDisplay(usage, t) : null),
    [align, usage, t],
  );

  const hasMoreItems = Boolean(copyLinkText || onDelete || extra.quote || extra.rewind);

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

  const editBtn = extra.edit ? (
    <button
      key="edit"
      type="button"
      className="nara-msg-action-btn"
      data-tooltip={t('messageTools.edit')}
      aria-label={t('messageTools.edit')}
      onClick={(e) => {
        e.stopPropagation();
        extra.edit?.();
      }}
    >
      <PencilLine size={14} strokeWidth={2} />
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
          {editBtn}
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
            style={menuStyle}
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
            {extra.quote && (
              <button
                type="button"
                role="menuitem"
                className="nara-ctx-item"
                onClick={() => {
                  setMenuOpen(false);
                  extra.quote?.();
                }}
              >
                <span className="nara-ctx-icon">
                  <TextQuote size={14} />
                </span>
                <span className="nara-ctx-label">{t('messageTools.quote')}</span>
              </button>
            )}
            {(copyLinkText || extra.quote) && (onDelete || extra.rewind) && (
              <div className="nara-ctx-divider" />
            )}
            {extra.rewind && (
              <button
                type="button"
                role="menuitem"
                className="nara-ctx-item"
                onClick={() => {
                  setMenuOpen(false);
                  extra.rewind?.();
                }}
              >
                <span className="nara-ctx-icon">
                  <Undo2 size={14} />
                </span>
                <span className="nara-ctx-label">{t('rewind.action')}</span>
              </button>
            )}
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
