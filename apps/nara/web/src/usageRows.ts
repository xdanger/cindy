/**
 * Layout of the Usage page's quota list: one conclusion first, then one aligned row per account,
 * pooling a provider's accounts once the list is long. The rules follow the desktop menu bar's
 * "All models" page (`apps/desktop/src/main/menubar/snapshot.ts`: `quotaVerdict`, `pool`), so
 * both surfaces call the same accounts low and fold the same ones together.
 */
import {
  selectPluginWindowsForModel,
  type PluginQuotaModelRef,
  type PluginQuotaWindow,
} from '@cindy/maker-shared/plugin-engine-quota';
import { computeWeightedQuotaPool, type QuotaPoolMemberInput } from '@cindy/maker-shared/quota-pool-math';
import { capacityIsOnePool } from '@cindy/maker-shared/subscription-capacity';
import { modelBrand } from '@cindy/model-providers/model-brand';
import {
  USAGE_FAMILY_ORDER,
  isAntigravityAccount,
  quotaWindowLabel,
  remainingPercent,
  toPluginQuotaWindow,
  usageLevel,
  type UsageAccount,
  type UsageBalance,
  type UsageFamily,
  type UsageLevel,
  type UsageWindow,
} from './providerUsage';

/** Above this many measured accounts, a provider's accounts fold into one row. */
export const POOL_ACCOUNT_LIMIT = 6;
/** A provider needs this many accounts to fold. */
export const POOL_MIN_MEMBERS = 3;
/** A folded row lists up to this many low accounts beneath it; more become one summary line. */
export const POOL_LISTED_LOW = 2;
/** A folded row draws one bar per account up to this many, then a single average bar. */
export const POOL_MAX_SEGMENTS = 10;

export interface UsageLine {
  account: UsageAccount;
  /** The window that decides whether work can continue; null when nothing was read. */
  window: UsageWindow | null;
  /** 0–100 left in that window. */
  remaining: number | null;
  /** Every computer holding the account is unreachable: the reading says nothing about now. */
  stale: boolean;
  /** Credits or a prepaid balance keep the account working past its window. */
  backed: boolean;
  /**
   * Set when only a short window ran out while the longer ones have room: the share (0–100)
   * the account is back to once the short window resets.
   */
  recoversTo: number | null;
  /** Waiting on a reset rather than out of quota: a spent short window, or a limit its computer reports. */
  blocked: boolean;
  /** Needs attention now: colored by the quota rule, reachable, not backed, not merely throttled. */
  low: boolean;
  /** Color of the row: only a low account is colored. */
  level: UsageLevel;
}

interface Reading {
  window: UsageWindow;
  remaining: number;
  recoversTo: number | null;
  limits: readonly UsageWindow[];
}

const WEEK_MINUTES = 10_080;

/**
 * The window with the least left. Among spent ones the last to reset wins: work is back only
 * once every one of them has reset, and an unknown reset promises nothing.
 */
function least(windows: readonly UsageWindow[]): UsageWindow | null {
  let best: UsageWindow | null = null;
  for (const window of windows) {
    if (!best) {
      best = window;
      continue;
    }
    const diff = remainingPercent(window) - remainingPercent(best);
    if (diff < 0) best = window;
    else if (diff === 0 && remainingPercent(window) <= 0) {
      if ((window.resetsAtMs ?? Infinity) > (best.resetsAtMs ?? Infinity)) best = window;
    }
  }
  return best;
}

/** Resets within the week, so running it dry is a pause rather than the end of the cycle. */
function isShort(window: UsageWindow): boolean {
  if (window.kind === 'session') return true;
  // A plugin's own period ("daily") arrives as a scoped window with a stated length.
  return window.kind === 'scoped' && window.windowMinutes > 0 && window.windowMinutes < WEEK_MINUTES;
}

/**
 * What one set of limits leaves: the weekly or monthly cycle speaks for it, and a short window
 * takes over only once it is spent while the cycle still has room, when its reset is what
 * brings work back (docs/product-rules/model-groups.md, "额度汇总与恢复").
 */
function readWindows(windows: readonly UsageWindow[]): Reading | null {
  const cycle = least(windows.filter((window) => !isShort(window)));
  const short = least(windows.filter(isShort));
  if (!cycle) return short ? { window: short, remaining: remainingPercent(short), recoversTo: null, limits: windows } : null;
  const room = remainingPercent(cycle);
  if (room > 0) {
    return short && remainingPercent(short) <= 0
      ? { window: short, remaining: 0, recoversTo: room, limits: windows }
      : { window: cycle, remaining: room, recoversTo: null, limits: windows };
  }
  // Nothing is left: work is back when the last spent window resets, short or not.
  const spent = least(windows.filter((window) => remainingPercent(window) <= 0));
  return { window: spent ?? cycle, remaining: 0, recoversTo: null, limits: windows };
}

/**
 * Whether `a` speaks for the account rather than `b`. Model groups run independently, so the one
 * that lets work continue soonest wins: a group that works now, by its room; otherwise the one
 * back first, whether it waits on a short window or on its whole cycle; an unknown reset last.
 */
function outranks(a: Reading, b: Reading): boolean {
  const usable = (reading: Reading) => reading.recoversTo === null && reading.remaining > 0;
  if (usable(a) !== usable(b)) return usable(a);
  if (usable(a)) return a.remaining > b.remaining;
  const backAt = (reading: Reading) => reading.window.resetsAtMs ?? Infinity;
  if (backAt(a) !== backAt(b)) return backAt(a) < backAt(b);
  return (a.recoversTo ?? 0) > (b.recoversTo ?? 0);
}

function isGoogleGeminiModelId(id: string): boolean {
  const normalized = id.trim();
  if (!normalized) return false;
  return (
    normalized.toLowerCase() === 'gemini' ||
    /^gemini(?:-|$)/i.test(normalized) ||
    modelBrand({ id: normalized })?.key === 'google'
  );
}

function antigravityScopedLimitSets(windows: readonly UsageWindow[]): UsageWindow[][] {
  const eligible = windows.filter(
    (window) => Array.isArray(window.models) || !window.group || /gemini/i.test(window.group),
  );
  const rows = new Map<PluginQuotaWindow, UsageWindow>(
    eligible.map((window) => [toPluginQuotaWindow(window), window]),
  );
  const modelIds = new Set<string>();
  for (const window of eligible) {
    const geminiGroup = /gemini/i.test(window.group ?? '');
    for (const id of window.models ?? []) {
      if (id.trim() && (isGoogleGeminiModelId(id) || geminiGroup)) modelIds.add(id);
    }
  }
  const refs: PluginQuotaModelRef[] =
    modelIds.size > 0 ? [...modelIds].map((id) => ({ id })) : [{ id: 'gemini', displayName: 'Gemini' }];
  return refs.flatMap((model) => {
    const picked = selectPluginWindowsForModel([...rows.keys()], model, 0, {
      strictModelMatch: true,
      includeExpired: true,
      knownMultiPool: true,
    }).windows;
    return picked.length > 0 ? [picked.map((row) => rows.get(row)!)] : [];
  });
}

/**
 * The sets of limits an account can work under. Each named model group is one alternative,
 * bound by its own windows together with the account-wide ones that carry no group; an account
 * without named groups has a single set.
 */
function limitSets(account: UsageAccount): UsageWindow[][] {
  // Outside plugin engines a scoped window is one model's own limit: it binds only that model,
  // so it speaks up when nothing account-wide was read.
  const wide =
    account.family === 'plugin' ? account.windows : account.windows.filter((window) => window.kind !== 'scoped');
  const windows = wide.length > 0 ? wide : account.windows;
  const antigravity = isAntigravityAccount(account);
  if (antigravity && windows.some((window) => Array.isArray(window.models))) {
    return antigravityScopedLimitSets(windows);
  }
  const shared = windows.filter((window) => !window.group);
  const named = new Map<string, UsageWindow[]>();
  for (const window of windows) {
    if (window.group) named.set(window.group, [...(named.get(window.group) ?? []), window]);
  }
  if (named.size === 0) return shared.length > 0 ? [shared] : [];
  if (antigravity) {
    const gemini = [...named.entries()]
      .filter(([name]) => /gemini/i.test(name))
      .map(([, members]) => [...shared, ...members]);
    return gemini.length > 0 ? gemini : shared.length > 0 ? [shared] : [];
  }
  return [...named.values()].map((members) => [...shared, ...members]);
}

/**
 * The reading that stands for the account: of the limit sets it can work under, the one that
 * lets work continue soonest.
 */
function readAccount(account: UsageAccount): Reading | null {
  let best: Reading | null = null;
  for (const windows of limitSets(account)) {
    const reading = readWindows(windows);
    if (reading && (!best || outranks(reading, best))) best = reading;
  }
  return best;
}

export function usageLine(account: UsageAccount): UsageLine {
  const reading = readAccount(account);
  const window = reading?.window ?? null;
  const remaining = reading?.remaining ?? null;
  const recoversTo = reading?.recoversTo ?? null;
  const stale = account.lastSeenAtMs != null;
  const backed =
    account.creditsUnlimited || (account.credits ?? 0) > 0 || (account.prepaidUsd ?? 0) > 0;
  // The computer running it says it is held back even though the last reading shows room.
  const blocked = !backed && (recoversTo !== null || (account.status === 'limited' && (remaining ?? 0) > 0));
  const ruled = remaining === null ? 'normal' : usageLevel(remaining);
  const low = remaining !== null && ruled !== 'normal' && !stale && !backed && !blocked;
  return { account, window, remaining, stale, backed, blocked, recoversTo, low, level: low ? ruled : 'normal' };
}

function usedUp(line: UsageLine): boolean {
  return line.remaining !== null && line.remaining <= 0;
}

export interface UsagePoolSummary {
  /** Low accounts in the pool. */
  n: number;
  /** Every member is low. */
  all: boolean;
  /** Every low member is used up, not just running low. */
  used: boolean;
  level: UsageLevel;
  firstResetMs: number | null;
}

export interface UsagePool {
  id: string;
  family: UsageFamily;
  brand: string;
  harnessBrand?: 'antigravity';
  providerId: string;
  /** Most room first. */
  members: UsageLine[];
  average: number;
  weighted: boolean;
  level: UsageLevel;
  low: UsageLine[];
  recoversTo: number | null;
  /** Replaces the low members' own rows when there are more than `POOL_LISTED_LOW`. */
  summary: UsagePoolSummary | null;
}

export type UsageRow =
  | { kind: 'account'; line: UsageLine }
  | { kind: 'pool'; pool: UsagePool }
  | { kind: 'balance'; balance: UsageBalance };

function poolMember(line: UsageLine, nowMs: number): QuotaPoolMemberInput {
  const { account } = line;
  const reading = readAccount(account);
  const limits = reading?.limits ?? [];
  const cycle = least(limits.filter((window) => !isShort(window)));
  const group = cycle?.group ?? reading?.window.group ?? limits.find((window) => window.group)?.group ?? null;
  return {
    id: account.id,
    name: account.brand,
    family: account.family === 'plugin' ? account.providerId : account.family,
    plan: account.capacityPlan ?? account.plan,
    windows: limits.map((window) => ({
      remainingPercent: remainingPercent(window),
      resetsAtMs: window.resetsAtMs !== null && window.resetsAtMs > nowMs ? window.resetsAtMs : null,
      windowMinutes: window.windowMinutes > 0 ? window.windowMinutes : WEEK_MINUTES,
      kind: isShort(window) ? 'session' : window.kind === 'month' ? 'period' : window.kind,
      label: quotaWindowLabel(window, account.family === 'plugin'),
      groupKey: '',
    })),
    capacity: account.capacity ?? null,
    capacityGroupName: capacityIsOnePool(account.windows.map((window) => window.group)) ? null : group,
  };
}

function buildPool(id: string, members: UsageLine[], nowMs: number): UsagePool {
  const first = members[0]!.account;
  const low = members.filter((line) => line.low);
  let summary: UsagePoolSummary | null = null;
  if (low.length > POOL_LISTED_LOW) {
    const resets = low
      .map((line) => line.window?.resetsAtMs ?? null)
      .filter((at): at is number => at !== null && at > nowMs);
    summary = {
      n: low.length,
      all: low.length === members.length,
      used: low.every(usedUp),
      level: low.some((line) => line.level === 'error') ? 'error' : 'warn',
      firstResetMs: resets.length > 0 ? Math.min(...resets) : null,
    };
  }
  const weighted = computeWeightedQuotaPool(members.map((line) => poolMember(line, nowMs)), nowMs);
  const average = weighted.usableNowPercent ?? 0;
  const wave = weighted.shortThrottled ? weighted.recovery.nextWave : null;
  const projected = wave && wave.kind !== 'refill' ? wave.projectedPercent : null;
  const recoversTo = projected !== null && projected > average ? projected : null;
  return {
    id,
    family: first.family,
    brand: first.brand,
    ...(first.harnessBrand ? { harnessBrand: first.harnessBrand } : {}),
    providerId: first.providerId,
    members,
    average,
    weighted: weighted.hasWeightedCapacity,
    // An average of accounts that are all kept working is not a warning.
    level: low.length > 0 ? usageLevel(average) : 'normal',
    low,
    recoversTo,
    summary,
  };
}

function statusRank(line: UsageLine): number {
  const { status } = line.account;
  return status === 'ready' ? 0 : status === 'limited' ? 1 : status === 'unavailable' ? 2 : 3;
}

/** Usable accounts with the most room first, by the reading their rows show. */
function compareLines(a: UsageLine, b: UsageLine): number {
  const rank = statusRank(a) - statusRank(b);
  if (rank !== 0) return rank;
  if (a.remaining !== null && b.remaining !== null) {
    const diff = b.remaining - a.remaining;
    if (Math.abs(diff) >= 1) return diff;
    const reset = (a.window?.resetsAtMs ?? Infinity) - (b.window?.resetsAtMs ?? Infinity);
    if (reset !== 0 && Number.isFinite(reset)) return reset;
  } else if (a.remaining !== null || b.remaining !== null) {
    return a.remaining !== null ? -1 : 1;
  }
  return a.account.id.localeCompare(b.account.id);
}

/**
 * Rows in display order: providers in their fixed order, each one's accounts with the most room
 * first, then the Cindy balance. A short list stays flat; a reading from an unreachable computer
 * keeps its own row, where its age shows, rather than passing as quota available now.
 */
export function buildUsageRows(
  accounts: readonly UsageAccount[],
  balance: UsageBalance | null,
  nowMs: number,
): UsageRow[] {
  const lines = accounts.map(usageLine);
  const measured = lines.filter((line) => line.remaining !== null).length + (balance ? 1 : 0);
  const pooling = measured > POOL_ACCOUNT_LIMIT;
  const rows: UsageRow[] = [];
  for (const family of USAGE_FAMILY_ORDER) {
    const members = lines
      .filter((line) => line.account.family === family)
      .sort(compareLines);
    const byBrand = new Map<string, UsageLine[]>();
    if (pooling) {
      for (const line of members) {
        if (line.remaining === null || line.stale) continue;
        const id = `pool:${family}:${line.account.brand}`;
        byBrand.set(id, [...(byBrand.get(id) ?? []), line]);
      }
    }
    const pooled = new Set<UsageLine>();
    for (const [id, group] of byBrand) {
      if (group.length < POOL_MIN_MEMBERS) continue;
      for (const line of group) pooled.add(line);
      rows.push({ kind: 'pool', pool: buildPool(id, group, nowMs) });
    }
    for (const line of members) {
      if (!pooled.has(line)) rows.push({ kind: 'account', line });
    }
  }
  if (balance) rows.push({ kind: 'balance', balance });
  return rows;
}

export type UsageVerdictKind =
  | 'none'
  | 'subscriptionsUsed'
  | 'low'
  | 'lowOne'
  | 'usedMany'
  | 'usedOne'
  | 'restore'
  | 'waitReset'
  | 'fineOne'
  | 'fineBoth'
  | 'fineAll';

export interface UsageVerdict {
  kind: UsageVerdictKind;
  level: UsageLevel;
  /** Accounts the sentence counts (`low`, `usedMany`, `fineAll`). */
  n?: number;
  /** Account the sentence names (`lowOne`, `usedOne`, `restore`, `fineOne`). */
  name?: string;
  /** When the named account is back (`restore`). */
  resetsAtMs?: number;
  detail: { kind: 'balance' } | { kind: 'restore'; name: string; resetsAtMs: number } | null;
  /** Measured accounts, shown beside the sentence when it does not already count them. */
  count: number | null;
}

/** Name that tells an account from the others in the list: the product alone when it is the only one. */
export function usageAccountName(account: UsageAccount, all: readonly UsageAccount[]): string {
  const alone = all.every((other) => other === account || other.brand !== account.brand);
  return alone ? account.brand : (account.label ?? account.identity ?? account.brand);
}

/**
 * Says whether anything needs the user before any number does. The colored states name what
 * the rows beneath show in color; the all-clear stays quiet. Null when nothing reachable has a
 * reading, where the rows themselves say why.
 */
export function buildUsageVerdict(
  accounts: readonly UsageAccount[],
  balance: UsageBalance | null,
  balanceName: string,
  nowMs: number,
): UsageVerdict | null {
  const every = accounts.map(usageLine);
  const lines = every.filter((line) => line.remaining !== null);
  const measured = lines.length + (balance ? 1 : 0);
  const reachable = lines.filter((line) => !line.stale);
  const reachableCount = reachable.length + (balance ? 1 : 0);
  if (reachableCount === 0) return null;
  const count = measured > 1 ? measured : null;
  const nameOf = (line: UsageLine) => usageAccountName(line.account, accounts);
  const nextReset = (candidates: readonly UsageLine[]) =>
    candidates
      .flatMap((line) => {
        const at = line.window?.resetsAtMs ?? null;
        return at !== null && at > nowMs ? [{ name: nameOf(line), resetsAtMs: at }] : [];
      })
      .sort((a, b) => a.resetsAtMs - b.resetsAtMs)[0] ?? null;

  const throttled = reachable.filter((line) => line.blocked);
  const working =
    reachable.some((line) => !line.blocked && (!usedUp(line) || line.backed)) ||
    // A prepaid balance works without any window to show.
    // The single-account readers call any account without a window unavailable, balance or not.
    every.some((line) => line.remaining === null && !line.stale && line.backed && line.account.status !== 'signed-out');
  const balanceWorks = balance !== null && balance.fill > 0;
  if (!working && throttled.length === 0 && reachable.length > 0) {
    if (balanceWorks) {
      return { kind: 'subscriptionsUsed', level: 'error', detail: { kind: 'balance' }, count };
    }
    // Whatever refills first brings work back, a subscription or the Cindy period quota alike.
    const refill =
      balance !== null && balance.resetsAtMs !== null && balance.resetsAtMs > nowMs
        ? { name: balanceName, resetsAtMs: balance.resetsAtMs }
        : null;
    const reset = nextReset(reachable);
    const next = refill && (!reset || refill.resetsAtMs < reset.resetsAtMs) ? refill : reset;
    return { kind: 'none', level: 'error', detail: next ? { kind: 'restore', ...next } : null, count };
  }

  const lowLines = reachable.filter((line) => line.low);
  const balanceLow = balance !== null && balance.level !== 'normal';
  const lowCount = lowLines.length + (balanceLow ? 1 : 0);
  if (lowCount > 0) {
    const used = lowLines.every(usedUp) && (!balanceLow || balance.fill <= 0);
    const level: UsageLevel =
      lowLines.some((line) => line.level === 'error') || (balanceLow && balance.level === 'error')
        ? 'error'
        : 'warn';
    if (lowCount > 1) return { kind: used ? 'usedMany' : 'low', level, n: lowCount, detail: null, count };
    const only = lowLines[0] ?? null;
    const name = only ? nameOf(only) : balanceName;
    const backAtMs = only ? (only.window?.resetsAtMs ?? null) : balance!.resetsAtMs;
    if (used && backAtMs !== null && backAtMs > nowMs) {
      return { kind: 'restore', level, name, resetsAtMs: backAtMs, detail: null, count };
    }
    return { kind: used ? 'usedOne' : 'lowOne', level, name, detail: null, count };
  }

  if (throttled.length > 0) {
    // Only a spent short window's reset is known to bring work back.
    const next = nextReset(throttled.filter((line) => line.recoversTo !== null));
    return next
      ? { kind: 'restore', level: 'normal', ...next, detail: null, count }
      : { kind: 'waitReset', level: 'normal', detail: null, count };
  }

  if (reachableCount === 1) {
    const only = reachable[0];
    return { kind: 'fineOne', level: 'normal', name: only ? nameOf(only) : balanceName, detail: null, count: null };
  }
  return reachableCount === 2
    ? { kind: 'fineBoth', level: 'normal', detail: null, count: null }
    : { kind: 'fineAll', level: 'normal', n: reachableCount, detail: null, count: null };
}
