import { Fragment, useCallback, useEffect, useMemo, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { ChevronRight, CircleAlert, Clock, CloudOff, Coins, LogOut, Monitor, Sparkles, Wallet } from 'lucide-react';
import { formatCompactTokens } from '@cindy/maker-shared/usage-format';
import { formatLocalizedList, formatLocalizedNumber, useI18n, type SupportedLocale } from '../i18n';
import { modernLocaleOf } from '../i18n/locales';
import {
  USAGE_HARNESSES,
  dayValue,
  evenPaceRemaining,
  remainingPercent,
  usageLevel,
  type UsageAccount,
  type UsageBalance,
  type UsageFamily,
  type UsageHarness,
  type UsageLevel,
  type UsageOverview,
  type UsageWindow,
} from '../providerUsage';
import { useProviderUsage, usageAccountScope, usageRunnersOf } from '../useProviderUsage';
import {
  POOL_MAX_SEGMENTS,
  buildUsageRows,
  buildUsageVerdict,
  type UsageLine,
  type UsagePool,
  type UsageVerdict,
} from '../usageRows';
import type { AuthState, RunnerDevice } from '../types';
import { ModelBrandIcon } from './ModelPicker';
import { formatCountdown } from './usageCountdown';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Countdowns show minutes at most, so twice a minute keeps them honest. */
const CLOCK_TICK_MS = 30_000;
const TOP_MODELS = 5;

const HARNESS_NAMES: Readonly<Record<UsageHarness, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  acp: 'ACP',
};

/** A summary this old has missed several refreshes: say when it was read. */
const OVERVIEW_STALE_MS = 15 * MINUTE;

function localIsoDay(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function formatUnit(value: number, unit: 'day' | 'hour' | 'minute', locale: SupportedLocale): string {
  try {
    return new Intl.NumberFormat(modernLocaleOf(locale), {
      style: 'unit',
      unit,
      unitDisplay: 'narrow',
      maximumFractionDigits: 0,
    }).format(value);
  } catch {
    return `${value}${unit[0]}`;
  }
}

function formatPercent(value: number, locale: SupportedLocale): string {
  return formatLocalizedNumber(Math.round(value) / 100, locale, { style: 'percent', maximumFractionDigits: 0 });
}

function formatDateTime(ms: number, locale: SupportedLocale): string {
  try {
    return new Intl.DateTimeFormat(modernLocaleOf(locale), {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(ms);
  } catch {
    return new Date(ms).toLocaleString();
  }
}

function formatAgo(sinceMs: number, nowMs: number, locale: SupportedLocale): string {
  const elapsed = Math.max(0, nowMs - sinceMs);
  const [value, unit]: [number, Intl.RelativeTimeFormatUnit] =
    elapsed >= DAY
      ? [Math.round(elapsed / DAY), 'day']
      : elapsed >= HOUR
        ? [Math.round(elapsed / HOUR), 'hour']
        : [Math.max(1, Math.round(elapsed / MINUTE)), 'minute'];
  try {
    return new Intl.RelativeTimeFormat(modernLocaleOf(locale), { numeric: 'always', style: 'short' }).format(
      -value,
      unit,
    );
  } catch {
    return new Date(sinceMs).toLocaleString();
  }
}

function formatUpdatedAgo(updatedAtMs: number | null, nowMs: number, locale: SupportedLocale): string | null {
  return updatedAtMs !== null && updatedAtMs > 0 ? formatAgo(updatedAtMs, nowMs, locale) : null;
}

function formatMoney(value: number, symbol: string, locale: SupportedLocale): string {
  if (value > 0 && value < 0.01) {
    return `<${symbol}${formatLocalizedNumber(0.01, locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  }
  const digits = value >= 100 ? 0 : 2;
  return `${symbol}${formatLocalizedNumber(value, locale, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

/** ISO day → local calendar label; parsed as a plain date so no timezone shifts it. */
function formatDay(isoDay: string, locale: SupportedLocale): string {
  const [year, month, day] = isoDay.split('-').map(Number);
  try {
    return new Intl.DateTimeFormat(modernLocaleOf(locale), { month: 'short', day: 'numeric' }).format(
      new Date(year!, month! - 1, day!),
    );
  } catch {
    return isoDay;
  }
}

function FamilyLogo({ family, brand, harnessBrand }: { family: UsageFamily; brand: string; harnessBrand?: 'antigravity' }) {
  if (family === 'claude') return <ModelBrandIcon kind="anthropic" size={15} />;
  if (family === 'codex') return <ModelBrandIcon kind="openai" size={15} />;
  if (family === 'plugin' && harnessBrand === 'antigravity') return <ModelBrandIcon kind="gemini" size={15} />;
  return <span className="nara-usage-monogram">{[...brand.trim()][0]?.toUpperCase() ?? '?'}</span>;
}

function Meter({
  remaining,
  level,
  pace,
  recoversTo,
  empty,
  label,
  paceTitle,
}: {
  /** 0–1 */
  remaining: number;
  level: UsageLevel;
  /** 0–1 share an even pace would leave, or null when unknown. */
  pace?: number | null;
  /** 0–1 the bar is back to once a short window resets. */
  recoversTo?: number | null;
  /** Used up with nothing keeping it working: there is no fill to color, so the rim says it. */
  empty?: boolean;
  /** Omitted inside a control that already names the reading. */
  label?: string;
  paceTitle?: string;
}) {
  const meter = label
    ? ({
        role: 'meter',
        'aria-valuemin': 0,
        'aria-valuemax': 100,
        'aria-valuenow': Math.round(remaining * 100),
        'aria-label': label,
      } as const)
    : ({ 'aria-hidden': true } as const);
  return (
    <span className={`nara-usage-meter ${level} ${empty ? 'empty' : ''}`} title={paceTitle} {...meter}>
      {recoversTo != null && recoversTo > 0 && (
        <span className="nara-usage-meter-recover" style={{ width: `${recoversTo * 100}%` }} />
      )}
      {remaining > 0 && <span className="nara-usage-meter-fill" style={{ width: `${remaining * 100}%` }} />}
      {pace != null && <span className="nara-usage-meter-pace" style={{ left: `${pace * 100}%` }} />}
    </span>
  );
}

/** "12" large and "%" small, in the locale's own order and spacing. */
function PercentValue({ value }: { value: number }) {
  const { locale } = useI18n();
  let parts: Intl.NumberFormatPart[];
  try {
    parts = new Intl.NumberFormat(modernLocaleOf(locale), { style: 'percent', maximumFractionDigits: 0 }).formatToParts(
      Math.round(value) / 100,
    );
  } catch {
    parts = [
      { type: 'integer', value: String(Math.round(value)) },
      { type: 'percentSign', value: '%' },
    ];
  }
  return (
    <span className="nara-usage-value">
      {parts.map((part, index) =>
        part.type === 'percentSign' || part.type === 'literal' ? (
          <span key={index} className="nara-usage-value-unit">
            {part.value}
          </span>
        ) : (
          part.value
        ),
      )}
    </span>
  );
}

function ResetCell({ resetsAtMs, nowMs, urgent }: { resetsAtMs: number | null; nowMs: number; urgent: boolean }) {
  const { t, locale } = useI18n();
  if (resetsAtMs === null || resetsAtMs <= nowMs) return <span className="nara-usage-reset" />;
  const time = formatCountdown(resetsAtMs - nowMs, t, locale);
  return (
    <span
      className={`nara-usage-reset ${urgent ? 'urgent' : ''}`}
      title={t('usage.resetsAt', { date: formatDateTime(resetsAtMs, locale) })}
      aria-label={t('usage.resetsIn', { time })}
    >
      {time}
    </span>
  );
}

/** "5h", "15m", "1d": the shortest exact unit; whole hours when the length is unknown. */
function formatWindowLength(minutes: number, locale: SupportedLocale): string {
  if (minutes <= 0) return formatUnit(1, 'hour', locale);
  if (minutes % 1440 === 0) return formatUnit(minutes / 1440, 'day', locale);
  if (minutes % 60 === 0) return formatUnit(minutes / 60, 'hour', locale);
  return formatUnit(minutes, 'minute', locale);
}

function WindowRow({ window, nowMs }: { window: UsageWindow; nowMs: number }) {
  const { t, locale } = useI18n();
  const remaining = remainingPercent(window);
  const level = usageLevel(remaining);
  const pace = evenPaceRemaining(window, nowMs);
  const name =
    window.kind === 'scoped'
      ? (window.label ?? formatWindowLength(window.windowMinutes, locale))
      : window.kind === 'week'
        ? t('usage.window.week')
        : window.kind === 'month'
          ? t(window.label === 'code' ? 'usage.window.monthCode' : 'usage.window.month')
          : formatWindowLength(window.windowMinutes, locale);
  const percent = formatPercent(remaining, locale);
  // The group heading beside the rows is not tied to the meter; say it in the meter's own name.
  const spokenName = window.group ? `${window.group} · ${name}` : name;
  return (
    <div className={`nara-usage-line nara-usage-window ${level}`}>
      <span className="nara-usage-window-name" title={name}>
        {name}
      </span>
      <Meter
        remaining={remaining / 100}
        level={level}
        pace={pace}
        label={t('usage.windowLeft', { window: spokenName, percent })}
        paceTitle={pace !== null ? t('usage.pace', { percent: formatPercent(pace * 100, locale) }) : undefined}
      />
      <PercentValue value={remaining} />
      <ResetCell resetsAtMs={window.resetsAtMs} nowMs={nowMs} urgent={level !== 'normal'} />
    </div>
  );
}

/** Everything read about one account: each window with its pace, then where it is signed in. */
function AccountDetail({
  account,
  nowMs,
  id,
  showUpdatedAt = true,
}: {
  account: UsageAccount;
  nowMs: number;
  id: string;
  showUpdatedAt?: boolean;
}) {
  const { t, locale } = useI18n();
  const updatedAgo = showUpdatedAt ? formatUpdatedAgo(account.updatedAtMs, nowMs, locale) : null;
  const deviceNames = formatLocalizedList(
    account.devices.map((device) => device.name),
    locale,
  );
  return (
    <div className={`nara-usage-detail ${account.lastSeenAtMs != null ? 'stale' : ''}`} id={id}>
      {account.windows.map((window, index) => (
        <Fragment key={window.id}>
          {window.group && window.group !== account.windows[index - 1]?.group && (
            <span className="nara-usage-group" title={window.group}>
              {window.group}
            </span>
          )}
          <WindowRow window={window} nowMs={nowMs} />
        </Fragment>
      ))}
      <div className="nara-usage-facts">
        {account.plan && <span className="nara-usage-plan">{account.plan}</span>}
        {account.status === 'limited' && (
          <span className="nara-usage-fact error">
            <CircleAlert size={11} aria-hidden="true" />
            <span>{t('usage.status.limited')}</span>
          </span>
        )}
        {updatedAgo && (
          <span className="nara-usage-fact" title={formatDateTime(account.updatedAtMs!, locale)}>
            <Clock size={11} aria-hidden="true" />
            <span>{t('usage.updatedAt', { time: updatedAgo })}</span>
          </span>
        )}
        <span className="nara-usage-fact" title={deviceNames}>
          <Monitor size={11} aria-hidden="true" />
          <span>{deviceNames}</span>
        </span>
        {(account.creditsUnlimited || (account.credits !== null && account.credits > 0)) && (
          <span className="nara-usage-fact" title={t('usage.credits')}>
            <Coins size={11} aria-hidden="true" />
            <span>
              {account.creditsUnlimited ? t('usage.unlimited') : formatLocalizedNumber(account.credits ?? 0, locale)}
            </span>
          </span>
        )}
        {account.prepaidUsd !== null && (
          <span className="nara-usage-fact" title={t('usage.prepaid')}>
            <Wallet size={11} aria-hidden="true" />
            <span>{formatMoney(account.prepaidUsd, '$', locale)}</span>
          </span>
        )}
      </div>
    </div>
  );
}

function AccountRow({
  line,
  member,
  open,
  onToggle,
  nowMs,
}: {
  line: UsageLine;
  /** Listed under its provider's folded row, which already shows the product. */
  member: boolean;
  open: boolean;
  onToggle: () => void;
  nowMs: number;
}) {
  const { t, locale } = useI18n();
  const { account, window, remaining } = line;
  const sub = [account.label, account.identity].filter(Boolean).join(' · ');
  const name = member ? sub || account.brand : account.brand;
  const spokenName = member || !sub ? name : `${account.brand} · ${sub}`;
  const timedOut = account.usageRefreshTimedOut === true && !line.stale;
  const showFallbackTimeout = timedOut && remaining !== null;
  const updatedAgo = formatUpdatedAgo(account.updatedAtMs, nowMs, locale);
  const timedOutText = t('usage.status.timedOut');
  const timedOutLabel = updatedAgo ? `${timedOutText} · ${t('usage.updatedAt', { time: updatedAgo })}` : timedOutText;
  const ago = line.stale ? formatAgo(account.lastSeenAtMs!, nowMs, locale) : null;
  const reason =
    remaining !== null
      ? null
      : account.status === 'signed-out'
        ? t('usage.status.signedOut')
        : ago
          ? `${t('usage.status.unavailable')} · ${ago}`
          : timedOut
            ? timedOutText
            : t('usage.status.unavailable');
  const resetsAtMs = window?.resetsAtMs ?? null;
  const detailId = `nara-usage-detail-${account.id}`;
  return (
    <>
      <button
        type="button"
        className={`nara-usage-line nara-usage-account ${line.level} ${member ? 'member' : ''} ${line.low ? 'low' : ''} ${line.stale ? 'stale' : ''} ${showFallbackTimeout ? 'timed-out' : ''}`}
        aria-expanded={open}
        aria-controls={detailId}
        aria-label={
          remaining === null
            ? [`${spokenName}: ${reason}`, ...(account.running > 0 ? [t('usage.running', { count: account.running })] : [])].join(', ')
            : [
                t('usage.windowLeft', { window: spokenName, percent: formatPercent(remaining, locale) }),
                ...(ago
                  ? [t('usage.lastSeen', { time: ago })]
                  : resetsAtMs !== null && resetsAtMs > nowMs
                    ? [t('usage.resetsIn', { time: formatCountdown(resetsAtMs - nowMs, t, locale) })]
                    : []),
                ...(showFallbackTimeout ? [timedOutLabel] : []),
                ...(account.running > 0 ? [t('usage.running', { count: account.running })] : []),
              ].join(', ')
        }
        onClick={onToggle}
      >
        <span className="nara-usage-icon" aria-hidden="true">
          {!member && <FamilyLogo family={account.family} brand={account.brand} harnessBrand={account.harnessBrand} />}
        </span>
        <span className="nara-usage-name" title={spokenName}>
          <span className="nara-usage-name-main">{name}</span>
          {!member && sub && <span className="nara-usage-name-sub">{sub}</span>}
          {account.running > 0 && (
            <span className="nara-usage-running" title={t('usage.running', { count: account.running })}>
              <span className="nara-running-dot" aria-hidden="true" />
              <span>{formatLocalizedNumber(account.running, locale)}</span>
            </span>
          )}
        </span>
        {remaining === null ? (
          <span className="nara-usage-reason">
            {account.status === 'signed-out' ? (
              <LogOut size={12} aria-hidden="true" />
            ) : ago ? (
              <CloudOff size={12} aria-hidden="true" />
            ) : timedOut ? (
              <Clock size={12} aria-hidden="true" />
            ) : (
              <CircleAlert size={12} aria-hidden="true" />
            )}
            <span>{reason}</span>
          </span>
        ) : (
          <>
            <Meter
              remaining={remaining / 100}
              level={line.level}
              recoversTo={line.recoversTo !== null ? line.recoversTo / 100 : null}
              empty={line.low && remaining <= 0}
            />
            <PercentValue value={remaining} />
            {ago ? (
              <span className="nara-usage-reset" title={t('usage.lastSeen', { time: ago })}>
                <CloudOff size={10} aria-hidden="true" />
                {ago}
              </span>
            ) : (
              <ResetCell resetsAtMs={window?.resetsAtMs ?? null} nowMs={nowMs} urgent={line.low} />
            )}
          </>
        )}
        <ChevronRight className="nara-usage-chevron" size={13} aria-hidden="true" />
        {showFallbackTimeout && (
          <span
            className="nara-usage-freshness"
            title={updatedAgo ? formatDateTime(account.updatedAtMs!, locale) : undefined}
          >
            <Clock size={10} aria-hidden="true" />
            <span>{timedOutLabel}</span>
          </span>
        )}
      </button>
      {open && <AccountDetail account={account} nowMs={nowMs} id={detailId} showUpdatedAt={!showFallbackTimeout} />}
    </>
  );
}

function PoolRows({
  pool,
  expanded,
  toggle,
  nowMs,
}: {
  pool: UsagePool;
  expanded: ReadonlySet<string>;
  toggle: (id: string) => void;
  nowMs: number;
}) {
  const { t, locale } = useI18n();
  const open = expanded.has(pool.id);
  const count = pool.members.length;
  const averaged = count > POOL_MAX_SEGMENTS;
  const averageLabel = t(pool.weighted ? 'usage.pool.weighted' : 'usage.pool.average');
  const { summary } = pool;
  const listed = open ? pool.members : summary ? [] : pool.low;
  const summaryText = summary
    ? summary.all
      ? t(summary.used ? 'usage.pool.usedAll' : 'usage.pool.lowAll')
      : t(summary.used ? 'usage.pool.used' : 'usage.pool.low', { n: summary.n })
    : '';
  return (
    <>
      <button
        type="button"
        className={`nara-usage-line nara-usage-pool ${open ? 'open' : ''}`}
        aria-expanded={open}
        aria-label={`${pool.brand}: ${t('usage.verdict.count', { n: count })}, ${t('usage.windowLeft', {
          window: averageLabel,
          percent: formatPercent(pool.average, locale),
        })}`}
        onClick={() => toggle(pool.id)}
      >
        <span className="nara-usage-icon" aria-hidden="true">
          <FamilyLogo family={pool.family} brand={pool.brand} harnessBrand={pool.harnessBrand} />
        </span>
        <span className="nara-usage-name">
          <span className="nara-usage-name-main">{pool.brand}</span>
          <span className="nara-usage-name-count">{formatLocalizedNumber(count, locale)}</span>
        </span>
        {averaged ? (
          <>
            <Meter
              remaining={pool.average / 100}
              level={pool.level}
              recoversTo={pool.recoversTo !== null ? pool.recoversTo / 100 : null}
              empty={pool.members.every((line) => line.low && (line.remaining ?? 0) <= 0)}
            />
            <span className="nara-usage-value-title" title={averageLabel}>
              <PercentValue value={pool.average} />
            </span>
            <span className="nara-usage-reset" />
          </>
        ) : (
          <span className="nara-usage-segments">
            {pool.members.map((line) => (
              <Meter
                key={line.account.id}
                remaining={(line.remaining ?? 0) / 100}
                level={line.level}
                recoversTo={line.recoversTo !== null ? line.recoversTo / 100 : null}
                empty={line.low && (line.remaining ?? 0) <= 0}
              />
            ))}
          </span>
        )}
        <ChevronRight className="nara-usage-chevron" size={13} aria-hidden="true" />
      </button>
      {!open && summary && (
        <div className={`nara-usage-line nara-usage-summary ${summary.level}`}>
          <span className="nara-usage-icon" aria-hidden="true">
            <span className="nara-usage-dot" />
          </span>
          <span className="nara-usage-summary-text">
            {summary.firstResetMs !== null ? `${summaryText} · ${t('usage.pool.nextReset')}` : summaryText}
          </span>
          <ResetCell resetsAtMs={summary.firstResetMs} nowMs={nowMs} urgent={false} />
        </div>
      )}
      {listed.map((line) => (
        <AccountRow
          key={line.account.id}
          line={line}
          member
          open={expanded.has(line.account.id)}
          onToggle={() => toggle(line.account.id)}
          nowMs={nowMs}
        />
      ))}
    </>
  );
}

function BalanceRow({ balance, nowMs }: { balance: UsageBalance; nowMs: number }) {
  const { t } = useI18n();
  const name = t('usage.balance');
  return (
    <div className={`nara-usage-line nara-usage-balance ${balance.level}`}>
      <span className="nara-usage-icon" aria-hidden="true">
        <Sparkles size={14} />
      </span>
      <span className="nara-usage-name">
        <span className="nara-usage-name-main">Cindy AI</span>
        <span className="nara-usage-name-sub">{name}</span>
      </span>
      <Meter
        remaining={balance.fill}
        level={balance.level}
        empty={balance.level !== 'normal' && balance.fill <= 0}
        label={`${name}: ${balance.amount}`}
      />
      <span className="nara-usage-value">{balance.amount}</span>
      <ResetCell resetsAtMs={balance.resetsAtMs} nowMs={nowMs} urgent={balance.level !== 'normal'} />
    </div>
  );
}

function VerdictLine({ verdict, nowMs }: { verdict: UsageVerdict; nowMs: number }) {
  const { t, locale } = useI18n();
  const restore = (name: string, resetsAtMs: number) =>
    t('usage.verdict.restore', { name, time: formatCountdown(resetsAtMs - nowMs, t, locale) });
  const text =
    verdict.kind === 'restore'
      ? restore(verdict.name!, verdict.resetsAtMs!)
      : t(`usage.verdict.${verdict.kind}`, { n: verdict.n ?? 0, name: verdict.name ?? '' });
  const detail =
    verdict.detail === null
      ? null
      : verdict.detail.kind === 'balance'
        ? t('usage.verdict.balanceWorks')
        : restore(verdict.detail.name, verdict.detail.resetsAtMs);
  return (
    <header className={`nara-usage-verdict ${verdict.level}`}>
      {verdict.level !== 'normal' && <span className="nara-usage-dot" aria-hidden="true" />}
      <span className="nara-usage-verdict-text">{text}</span>
      {detail && <span className="nara-usage-verdict-detail">{detail}</span>}
      {verdict.count !== null && (
        <span className="nara-usage-verdict-count">{t('usage.verdict.count', { n: verdict.count })}</span>
      )}
    </header>
  );
}

function UsageHistory({
  overview,
  deviceName,
  nowMs,
}: {
  overview: UsageOverview;
  deviceName: string | null;
  nowMs: number;
}) {
  const { t, locale } = useI18n();
  const [hovered, setHovered] = useState<number | null>(null);
  const days = overview.days;
  const lastIndex = days.length - 1;
  const symbol = overview.moneySymbol;

  const stats = useMemo(() => {
    const total = days.reduce((sum, day) => sum + dayValue(day), 0);
    return {
      max: days.reduce((peak, day) => Math.max(peak, dayValue(day)), 0),
      total,
      paid: days.reduce((sum, day) => sum + day.paid, 0),
      tokens: days.reduce((sum, day) => sum + day.tokens, 0),
      average: total / days.length,
    };
  }, [days]);
  const shownIndex = stats.max > 0 && hovered !== null && hovered <= lastIndex ? hovered : lastIndex;
  const shown = days[shownIndex]!;
  const today = days[lastIndex]!;
  // The last day is the runner's "today" only while the summary is current: one kept from a
  // runner that has since gone quiet turns into yesterday's at midnight.
  const stale = nowMs - overview.generatedAtMs > OVERVIEW_STALE_MS;
  const latestLabel =
    !stale || today.day === localIsoDay(nowMs) ? t('usage.history.today') : formatDay(today.day, locale);
  const todayValue = dayValue(today);
  const anyUnpriced = days.some((day) => day.unpriced);
  const anyAcpQuote = days.some((day) => day.hasAcpQuote);
  const isNoEstimate = (value: number, unpriced: boolean | undefined, hasQuote: boolean | undefined) =>
    value === 0 && Boolean(unpriced) && !hasQuote;
  const formatEstimate = (value: number, unpriced: boolean | undefined, hasQuote: boolean | undefined) => {
    if (isNoEstimate(value, unpriced, hasQuote)) return t('usage.history.noEstimate');
    const amount = formatMoney(value, symbol, locale);
    return unpriced ? `${amount}+` : amount;
  };
  const harnesses = USAGE_HARNESSES.filter((harness) =>
    days.some((day) => day.value[harness] > 0 || (harness === 'acp' && (day.hasAcpTokens || day.unpriced))),
  );
  const models = overview.models.slice(0, TOP_MODELS);
  const topTokens = models[0]?.tokens ?? 0;
  const tokensText = (count: number) => t('messageActionBar.turnTokens', { tokens: formatCompactTokens(Math.round(count)) });
  // The nearest day to the pointer or finger: a column is far narrower than a fingertip.
  const scrub = (event: ReactPointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width <= 0) return;
    const index = Math.floor(((event.clientX - box.left) / box.width) * days.length);
    setHovered(Math.min(lastIndex, Math.max(0, index)));
  };

  return (
    <section className="nara-settings-card nara-usage-history" aria-label={t('usage.history.title')}>
      <header className="nara-usage-history-head">
        <span className="nara-usage-history-title">{t('usage.history.title')}</span>
        {deviceName && (
          // This runner counts only itself, so the totals below are one computer's.
          <span className="nara-usage-fact nara-usage-history-scope" title={deviceName}>
            <Monitor size={11} aria-hidden="true" />
            <span>{deviceName}</span>
          </span>
        )}
        {stale && (
          <span
            className="nara-usage-fact nara-usage-history-scope"
            title={t('usage.lastSeen', { time: formatAgo(overview.generatedAtMs, nowMs, locale) })}
          >
            <CloudOff size={11} aria-hidden="true" />
            <span>{formatAgo(overview.generatedAtMs, nowMs, locale)}</span>
          </span>
        )}
        <span className="nara-usage-history-note">{t('usage.history.valueNote')}</span>
      </header>

      <div className="nara-usage-stats">
        <div className="nara-usage-stat">
          <span className="nara-usage-stat-label">{latestLabel}</span>
          <span className={`nara-usage-stat-value ${isNoEstimate(todayValue, today.unpriced, today.hasAcpQuote) ? 'muted' : ''}`}>
            {formatEstimate(todayValue, today.unpriced, today.hasAcpQuote)}
          </span>
          <span className="nara-usage-stat-sub">{tokensText(today.tokens)}</span>
        </div>
        <div className="nara-usage-stat">
          <span className="nara-usage-stat-label">{t('usage.history.average')}</span>
          <span className={`nara-usage-stat-value ${isNoEstimate(stats.average, anyUnpriced, anyAcpQuote) ? 'muted' : ''}`}>
            {formatEstimate(stats.average, anyUnpriced, anyAcpQuote)}
          </span>
          <span className="nara-usage-stat-sub">{tokensText(stats.tokens / days.length)}</span>
        </div>
        <div className="nara-usage-stat">
          <span className="nara-usage-stat-label">{t('usage.history.total')}</span>
          <span className={`nara-usage-stat-value ${isNoEstimate(stats.total, anyUnpriced, anyAcpQuote) ? 'muted' : ''}`}>
            {formatEstimate(stats.total, anyUnpriced, anyAcpQuote)}
          </span>
          <span className="nara-usage-stat-sub">
            {stats.paid > 0
              ? t('usage.history.paid', { amount: formatMoney(stats.paid, symbol, locale) })
              : tokensText(stats.tokens)}
          </span>
        </div>
      </div>

      {harnesses.length > 0 && (
        <div className="nara-usage-readout" aria-live="off">
          <span className="nara-usage-readout-day">
            {shownIndex === lastIndex ? latestLabel : formatDay(shown.day, locale)}
          </span>
          {harnesses.map((harness) => (
            <span key={harness} className="nara-usage-key">
              <span className={`nara-usage-swatch ${harness}`} aria-hidden="true" />
              <span className="nara-usage-key-name">{HARNESS_NAMES[harness]}</span>
              <span className="nara-usage-key-value">
                {harness === 'acp'
                  ? formatEstimate(shown.value.acp, shown.unpriced, shown.hasAcpQuote)
                  : formatMoney(shown.value[harness], symbol, locale)}
              </span>
            </span>
          ))}
        </div>
      )}

      {stats.max > 0 && (
        <div
          className={`nara-usage-chart ${hovered !== null ? 'scrubbing' : ''}`}
          role="group"
          aria-label={t('usage.history.chartAria')}
        >
          <span className="nara-usage-chart-peak">{formatMoney(stats.max, symbol, locale)}</span>
          <div
            className="nara-usage-chart-plot"
            onPointerDown={scrub}
            onPointerMove={scrub}
            onPointerLeave={(event) => {
              if (event.pointerType === 'mouse') setHovered(null);
            }}
          >
            {days.map((day, index) => {
              const value = dayValue(day);
              return (
                <button
                  key={day.day}
                  type="button"
                  className={`nara-usage-col ${index === shownIndex && hovered !== null ? 'active' : ''}`}
                  aria-label={`${formatDay(day.day, locale)}: ${formatEstimate(value, day.unpriced, day.hasAcpQuote)}, ${tokensText(day.tokens)}`}
                  onFocus={() => setHovered(index)}
                  onBlur={() => setHovered((current) => (current === index ? null : current))}
                >
                  <span className="nara-usage-bar" style={{ height: `${(value / stats.max) * 100}%` }}>
                    {harnesses.map((harness) =>
                      day.value[harness] > 0 ? (
                        <span
                          key={harness}
                          className={`nara-usage-seg ${harness}`}
                          style={{ flexGrow: day.value[harness] / value }}
                        />
                      ) : null,
                    )}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="nara-usage-chart-axis" aria-hidden="true">
            <span>{formatDay(days[0]!.day, locale)}</span>
            <span>{latestLabel}</span>
          </div>
        </div>
      )}

      {models.length > 0 && (
        <div className="nara-usage-models">
          <div className="nara-usage-models-title">{t('usage.history.models')}</div>
          {models.map((model) => (
            <div key={`${model.harness}:${model.name}`} className="nara-usage-model">
              <span className="nara-usage-model-name" title={model.name}>
                {model.name}
              </span>
              <span className="nara-usage-model-track" aria-hidden="true">
                <span
                  className={`nara-usage-model-bar ${model.harness}`}
                  style={{ width: `${topTokens > 0 ? (model.tokens / topTokens) * 100 : 0}%` }}
                />
              </span>
              <span className="nara-usage-model-tokens">{formatCompactTokens(Math.round(model.tokens))}</span>
              <span className="nara-usage-model-value">{formatMoney(model.value, symbol, locale)}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function SkeletonRows() {
  return (
    <div className="nara-usage-skeleton" aria-hidden="true">
      <div className="nara-usage-skeleton-line head" />
      <div className="nara-usage-skeleton-line" />
      <div className="nara-usage-skeleton-line" />
    </div>
  );
}

export function UsageSettings({
  runners,
  auth,
}: {
  runners: readonly RunnerDevice[];
  auth: AuthState | null;
}) {
  const { t } = useI18n();
  const usageRunners = useMemo(() => usageRunnersOf(runners), [runners]);
  const usage = useProviderUsage(usageRunners, usageAccountScope(auth));
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === 'visible') setNowMs(Date.now());
    };
    const timer = window.setInterval(tick, CLOCK_TICK_MS);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, []);

  const balance = usage.overview?.balance ?? null;
  const rows = useMemo(() => buildUsageRows(usage.accounts, balance, nowMs), [usage.accounts, balance, nowMs]);
  const balanceName = t('usage.balance');
  // A summary kept from a runner that has gone quiet still lists its balance, but concludes nothing.
  const balanceFresh = usage.overview !== null && nowMs - usage.overview.generatedAtMs <= OVERVIEW_STALE_MS;
  const verdict = useMemo(
    () => buildUsageVerdict(usage.accounts, balanceFresh ? balance : null, balanceName, nowMs),
    [usage.accounts, balance, balanceFresh, balanceName, nowMs],
  );
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = useCallback((id: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);
  const hasRows = rows.length > 0;
  const hasHistory = (usage.overview?.days.length ?? 0) > 0;

  return (
    <div className="nara-settings-stack nara-usage" data-testid="nara-usage-settings">
      <section
        className="nara-settings-card nara-usage-quota"
        aria-label={t('usage.quotaAria')}
        aria-busy={usage.loading}
      >
        {verdict && <VerdictLine verdict={verdict} nowMs={nowMs} />}
        {hasRows && (
          <div className="nara-usage-lines">
            {rows.map((row) =>
              row.kind === 'pool' ? (
                <PoolRows key={row.pool.id} pool={row.pool} expanded={expanded} toggle={toggle} nowMs={nowMs} />
              ) : row.kind === 'balance' ? (
                <BalanceRow key="balance" balance={row.balance} nowMs={nowMs} />
              ) : (
                <AccountRow
                  key={row.line.account.id}
                  line={row.line}
                  member={false}
                  open={expanded.has(row.line.account.id)}
                  onToggle={() => toggle(row.line.account.id)}
                  nowMs={nowMs}
                />
              ),
            )}
          </div>
        )}
        {!hasRows && usage.loading && <SkeletonRows />}
        {!hasRows && !usage.loading && (
          <div className="nara-empty-muted">
            {!usage.hasOnlineRunner
              ? t('threads.noOnlineDevices')
              : usage.unreadableDeviceIds.length > 0
                ? t('usage.empty.unreadable')
                : t('usage.empty.none')}
          </div>
        )}
      </section>

      {hasHistory && (
        <UsageHistory overview={usage.overview!} deviceName={usage.overviewDeviceName} nowMs={nowMs} />
      )}
    </div>
  );
}
