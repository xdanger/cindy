import { Fragment, useEffect, useMemo, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { CircleAlert, CloudOff, Coins, LogOut, Monitor, RotateCcw, Sparkles, Wallet } from 'lucide-react';
import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import { formatCompactTokens } from '@cindy/maker-shared/usage-format';
import { formatLocalizedList, formatLocalizedNumber, useI18n, type SupportedLocale } from '../i18n';
import { modernLocaleOf } from '../i18n/locales';
import {
  USAGE_HARNESSES,
  bindingWindow,
  dayValue,
  evenPaceRemaining,
  groupUsageAccounts,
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
import { useProviderUsage, usageAccountScope } from '../useProviderUsage';
import type { AuthState, RunnerDevice } from '../types';
import { ModelBrandIcon } from './ModelPicker';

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

type Translate = ReturnType<typeof useI18n>['t'];

const UNSPACED_DURATION_LOCALES = new Set(['zh', 'ja']);

/** The two largest units, which is as precise as a quota countdown needs. */
function formatCountdown(ms: number, t: Translate, locale: SupportedLocale): string {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  const days = (n: number) => t('usage.duration.days', { n });
  const hours = (n: number) => t('usage.duration.hours', { n });
  const mins = (n: number) => t('usage.duration.minutes', { n });
  const join = (major: string, minor: string | null) =>
    minor === null
      ? major
      : `${major}${UNSPACED_DURATION_LOCALES.has(modernLocaleOf(locale).split('-')[0]!) ? '' : ' '}${minor}`;
  if (minutes < 60) return mins(minutes);
  if (minutes < 24 * 60) {
    const rest = minutes % 60;
    return join(hours(Math.floor(minutes / 60)), rest > 0 ? mins(rest) : null);
  }
  const hoursTotal = Math.round(ms / HOUR);
  const rest = hoursTotal % 24;
  return join(days(Math.floor(hoursTotal / 24)), rest > 0 ? hours(rest) : null);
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

function formatMoney(value: number, symbol: string, locale: SupportedLocale): string {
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

function FamilyLogo({ family, brand, providerId }: { family: UsageFamily; brand: string; providerId: string }) {
  if (family === 'claude') return <ModelBrandIcon kind="anthropic" size={15} />;
  if (family === 'codex') return <ModelBrandIcon kind="openai" size={15} />;
  if (family === 'plugin' && isAntigravityProviderId(providerId)) return <ModelBrandIcon kind="antigravity" size={15} />;
  return <span className="nara-usage-monogram">{[...brand.trim()][0]?.toUpperCase() ?? '?'}</span>;
}

function Meter({
  remaining,
  level,
  pace,
  label,
  paceTitle,
}: {
  /** 0–1 */
  remaining: number;
  level: UsageLevel;
  /** 0–1 share an even pace would leave, or null when unknown. */
  pace: number | null;
  label: string;
  paceTitle?: string;
}) {
  return (
    <span
      className={`nara-usage-meter ${level}`}
      role="meter"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(remaining * 100)}
      aria-label={label}
      title={paceTitle}
    >
      <span className="nara-usage-meter-fill" style={{ width: `${remaining * 100}%` }} />
      {pace !== null && <span className="nara-usage-meter-pace" style={{ left: `${pace * 100}%` }} />}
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
      <RotateCcw size={10} aria-hidden="true" />
      <span>{time}</span>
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
    <div className={`nara-usage-row ${level}`}>
      <span className="nara-usage-row-name" title={name}>
        {name}
      </span>
      <Meter
        remaining={remaining / 100}
        level={level}
        pace={pace}
        label={t('usage.windowLeft', { window: spokenName, percent })}
        paceTitle={pace !== null ? t('usage.pace', { percent: formatPercent(pace * 100, locale) }) : undefined}
      />
      <span className="nara-usage-row-value">{percent}</span>
      <ResetCell resetsAtMs={window.resetsAtMs} nowMs={nowMs} urgent={level !== 'normal'} />
    </div>
  );
}

function AccountCard({ account, nowMs }: { account: UsageAccount; nowMs: number }) {
  const { t, locale } = useI18n();
  const stale = account.lastSeenAtMs != null;
  const subtitle = [account.label, account.identity].filter(Boolean).join(' · ');
  // A plugin limit that covers only some models names them, even once the other groups' windows lapse.
  const grouped = account.windows.some((window) => window.group);
  const binding = bindingWindow(account);
  const level = binding ? usageLevel(remainingPercent(binding)) : 'normal';
  const statusText =
    account.status === 'signed-out'
      ? t('usage.status.signedOut')
      : account.status === 'unavailable' || account.windows.length === 0
        ? t('usage.status.unavailable')
        : null;
  const deviceNames = formatLocalizedList(
    account.devices.map((device) => device.name),
    locale,
  );
  const extras: ReactNode[] = [];
  if (account.creditsUnlimited || (account.credits !== null && account.credits > 0)) {
    extras.push(
      <span key="credits" className="nara-usage-fact" title={t('usage.credits')}>
        <Coins size={11} aria-hidden="true" />
        <span>
          {account.creditsUnlimited ? t('usage.unlimited') : formatLocalizedNumber(account.credits ?? 0, locale)}
        </span>
      </span>,
    );
  }
  if (account.prepaidUsd !== null) {
    extras.push(
      <span key="prepaid" className="nara-usage-fact" title={t('usage.prepaid')}>
        <Wallet size={11} aria-hidden="true" />
        <span>{formatMoney(account.prepaidUsd, '$', locale)}</span>
      </span>,
    );
  }
  if (stale) {
    const ago = formatAgo(account.lastSeenAtMs!, nowMs, locale);
    extras.push(
      <span key="stale" className="nara-usage-fact" title={t('usage.lastSeen', { time: ago })}>
        <CloudOff size={11} aria-hidden="true" />
        <span>{ago}</span>
      </span>,
    );
  }
  return (
    <article className={`nara-usage-card ${stale ? 'stale' : ''}`} data-level={level}>
      <header className="nara-usage-card-head">
        <span className="nara-usage-logo" aria-hidden="true">
          <FamilyLogo family={account.family} brand={account.brand} providerId={account.providerId} />
        </span>
        <div className="nara-usage-card-id">
          <div className="nara-usage-card-title">
            <span className="nara-usage-brand">{account.brand}</span>
            {account.plan && <span className="nara-usage-plan">{account.plan}</span>}
          </div>
          {subtitle && (
            <div className="nara-usage-card-sub" title={subtitle}>
              {subtitle}
            </div>
          )}
        </div>
        <div className="nara-usage-card-state">
          {account.status === 'limited' && (
            <span className="nara-usage-flag error" title={t('usage.status.limited')} aria-label={t('usage.status.limited')}>
              <CircleAlert size={13} aria-hidden="true" />
            </span>
          )}
          {account.running > 0 && (
            <span className="nara-usage-running" title={t('usage.running', { count: account.running })}>
              <span className="nara-running-dot" aria-hidden="true" />
              <span>{formatLocalizedNumber(account.running, locale)}</span>
            </span>
          )}
        </div>
      </header>

      {account.windows.length > 0 ? (
        <div className="nara-usage-rows">
          {account.windows.map((window, index) => (
            <Fragment key={window.id}>
              {grouped && window.group && window.group !== account.windows[index - 1]?.group && (
                <span className="nara-usage-group" title={window.group}>
                  {window.group}
                </span>
              )}
              <WindowRow window={window} nowMs={nowMs} />
            </Fragment>
          ))}
        </div>
      ) : (
        <div className="nara-usage-status">
          {account.status === 'signed-out' ? (
            <LogOut size={12} aria-hidden="true" />
          ) : (
            <CircleAlert size={12} aria-hidden="true" />
          )}
          <span>{statusText}</span>
        </div>
      )}

      <footer className="nara-usage-card-foot">
        <span className="nara-usage-fact nara-usage-devices" title={deviceNames}>
          <Monitor size={11} aria-hidden="true" />
          <span>{deviceNames}</span>
        </span>
        {extras}
      </footer>
    </article>
  );
}

function BalanceCard({ balance, nowMs }: { balance: UsageBalance; nowMs: number }) {
  const { t } = useI18n();
  const name = t('usage.balance');
  return (
    <article className="nara-usage-card" data-level={balance.level}>
      <header className="nara-usage-card-head">
        <span className="nara-usage-logo" aria-hidden="true">
          <Sparkles size={14} />
        </span>
        <div className="nara-usage-card-id">
          <div className="nara-usage-card-title">
            <span className="nara-usage-brand">Cindy AI</span>
          </div>
          <div className="nara-usage-card-sub">{name}</div>
        </div>
      </header>
      <div className="nara-usage-rows">
        <div className={`nara-usage-row balance ${balance.level}`}>
          {/* Keeps this meter in line with every account's above. */}
          <span className="nara-usage-row-name" aria-hidden="true" />
          <Meter remaining={balance.fill} level={balance.level} pace={null} label={`${name}: ${balance.amount}`} />
          <span className="nara-usage-row-value">{balance.amount}</span>
          <ResetCell resetsAtMs={balance.resetsAtMs} nowMs={nowMs} urgent={balance.level !== 'normal'} />
        </div>
      </div>
    </article>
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
  const shownIndex = hovered !== null && hovered <= lastIndex ? hovered : lastIndex;
  const shown = days[shownIndex]!;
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
  const today = days[lastIndex]!;
  // The last day is the runner's "today" only while the summary is current: one kept from a
  // runner that has since gone quiet turns into yesterday's at midnight.
  const stale = nowMs - overview.generatedAtMs > OVERVIEW_STALE_MS;
  const latestLabel =
    !stale || today.day === localIsoDay(nowMs) ? t('usage.history.today') : formatDay(today.day, locale);
  const anyUnpriced = days.some((day) => day.unpriced);
  // Unpriced plugin-engine usage makes an amount a lower bound.
  const atLeast = (amount: string, unpriced: boolean | undefined) => (unpriced ? `${amount}+` : amount);
  // A harness nobody used in the period has no bars to key.
  const harnesses = USAGE_HARNESSES.filter((harness) => days.some((day) => day.value[harness] > 0));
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
          <span className="nara-usage-stat-value">
            {atLeast(formatMoney(dayValue(today), symbol, locale), today.unpriced)}
          </span>
          <span className="nara-usage-stat-sub">{tokensText(today.tokens)}</span>
        </div>
        <div className="nara-usage-stat">
          <span className="nara-usage-stat-label">{t('usage.history.average')}</span>
          <span className="nara-usage-stat-value">
            {atLeast(formatMoney(stats.average, symbol, locale), anyUnpriced)}
          </span>
          <span className="nara-usage-stat-sub">{tokensText(stats.tokens / days.length)}</span>
        </div>
        <div className="nara-usage-stat">
          <span className="nara-usage-stat-label">{t('usage.history.total')}</span>
          <span className="nara-usage-stat-value">
            {atLeast(formatMoney(stats.total, symbol, locale), anyUnpriced)}
          </span>
          <span className="nara-usage-stat-sub">
            {stats.paid > 0
              ? t('usage.history.paid', { amount: formatMoney(stats.paid, symbol, locale) })
              : tokensText(stats.tokens)}
          </span>
        </div>
      </div>

      {stats.max > 0 && (
        <>
          <div className="nara-usage-readout" aria-live="off">
            <span className="nara-usage-readout-day">
              {shownIndex === lastIndex ? latestLabel : formatDay(shown.day, locale)}
            </span>
            {harnesses.map((harness) => (
              <span key={harness} className="nara-usage-key">
                <span className={`nara-usage-swatch ${harness}`} aria-hidden="true" />
                <span className="nara-usage-key-name">{HARNESS_NAMES[harness]}</span>
                <span className="nara-usage-key-value">
                  {atLeast(formatMoney(shown.value[harness], symbol, locale), harness === 'acp' && shown.unpriced)}
                </span>
              </span>
            ))}
          </div>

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
                // A finger lifting keeps its day selected; a mouse leaving returns to today.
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
                    aria-label={`${formatDay(day.day, locale)}: ${atLeast(formatMoney(value, symbol, locale), day.unpriced)}, ${tokensText(day.tokens)}`}
                    onFocus={() => setHovered(index)}
                    onBlur={() => setHovered((current) => (current === index ? null : current))}
                  >
                    <span className="nara-usage-bar" style={{ height: `${(value / stats.max) * 100}%` }}>
                      {harnesses.map((harness) =>
                        day.value[harness] > 0 ? (
                          <span
                            key={harness}
                            className={`nara-usage-seg ${harness}`}
                            // Shares of the day, so a total under one unit still fills its bar.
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
        </>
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

function SkeletonCard() {
  return (
    <div className="nara-usage-card nara-usage-skeleton" aria-hidden="true">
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
  const usageRunners = useMemo(
    () =>
      runners
        .filter((runner) => !runner.isSelf && runner.remoteControlEnabled)
        .map((runner) => ({ deviceId: runner.deviceId, name: runner.name, online: runner.online })),
    [runners],
  );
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

  const groups = useMemo(() => groupUsageAccounts(usage.accounts), [usage.accounts]);
  const balance = usage.overview?.balance ?? null;
  const hasCards = groups.length > 0 || balance !== null;
  const hasHistory = (usage.overview?.days.length ?? 0) > 0;

  return (
    <div className="nara-settings-stack nara-usage" data-testid="nara-usage-settings">
      <section className="nara-usage-cards" aria-label={t('usage.quotaAria')} aria-busy={usage.loading}>
        {groups.map((group) =>
          group.accounts.map((account) => <AccountCard key={account.id} account={account} nowMs={nowMs} />),
        )}
        {balance && <BalanceCard balance={balance} nowMs={nowMs} />}
        {!hasCards && usage.loading && (
          <>
            <SkeletonCard />
            <SkeletonCard />
          </>
        )}
        {!hasCards && !usage.loading && (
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
