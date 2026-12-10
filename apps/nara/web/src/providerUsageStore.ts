/**
 * Shared, silently refreshing source for the Settings → Usage page.
 *
 * Reads happen only while the page is mounted and the tab is visible:
 * - on open, every online runner once (at most `DEVICE_FANOUT` at a time);
 * - every `POLL_MS` after that — the runner's own quota cache lives that long, so a faster
 *   poll would return the same numbers;
 * - when a runner announces a quota change, that runner alone, with notifications inside
 *   `PUSH_MERGE_MS` merged into one read and at least `PUSH_MIN_GAP_MS` between such reads.
 *   A notification during a read queues exactly one follow-up, so the last change is read.
 * A failed read keeps the previous numbers and waits for the next poll or notification; it
 * never retries by itself.
 *
 * After the page closes the readings (which include account emails) stay in memory for
 * `RETAIN_MS` so reopening is instant, then are dropped. They are never written to storage.
 */
import {
  mergeUsageAccounts,
  retainedUsageAccount,
  type UsageAccount,
  type UsageOverview,
} from './providerUsage';
import { PLUGIN_ENGINE_LIST_FAILED, type ProviderUsageDeviceRead } from './net/providerUsageRead';

export const USAGE_POLL_MS = 180_000;
export const USAGE_OVERVIEW_POLL_MS = 300_000;
export const USAGE_PUSH_MERGE_MS = 5_000;
export const USAGE_PUSH_MIN_GAP_MS = 15_000;
export const USAGE_RETAIN_MS = 10 * 60_000;
export const USAGE_CURRENT_MS = 2 * USAGE_POLL_MS;
const DEVICE_FANOUT = 3;

/** Runner pushes that mean "a quota or the account list changed; re-read if you care". */
const USAGE_PUSH_CHANNELS: ReadonlySet<string> = new Set([
  'usage:claude-subscription-changed',
  'usage:codex-account-changed',
  'usage:codex-provider-account-changed',
  'usage:subscription-provider-account-changed',
  'usage:xai-subscription-changed',
  'usage:xai-rate-limit-changed',
  'usage:xai-provider-rate-limit-changed',
  'subscription-accounts:changed',
  'maker:provider:changed',
  'maker:plugin-engines:changed',
]);

export function isUsagePushChannel(channel: string): boolean {
  return USAGE_PUSH_CHANNELS.has(channel);
}

export interface UsageRunner {
  deviceId: string;
  name: string;
  online: boolean;
}

export interface ProviderUsageSnapshot {
  accounts: UsageAccount[];
  overview: UsageOverview | null;
  /**
   * The computer the overview covers when its runner counts only its own usage; null when the
   * overview covers the whole account.
   */
  overviewDeviceName: string | null;
  /** True until every online runner has answered (or failed) once. */
  loading: boolean;
  hasOnlineRunner: boolean;
  /** Online runners whose latest read failed entirely. */
  unreadableDeviceIds: string[];
  currentByDevice: Readonly<Record<string, readonly UsageAccount[]>>;
  currentReadAtByDevice: Readonly<Record<string, number>>;
}

export interface ProviderUsageStoreDeps {
  /** `signal` aborts when the page stops watching: nothing not yet sent may be sent after. */
  readDevice(deviceId: string, signal: AbortSignal): Promise<ProviderUsageDeviceRead>;
  readOverview?(deviceId: string, signal: AbortSignal): Promise<UsageOverview | null>;
  now(): number;
}

interface DeviceState {
  read: ProviderUsageDeviceRead | null;
  /** When the latest read attempt started; 0 before the first. */
  startedAtMs: number;
  inFlight: boolean;
  /** A change arrived during the read: read once more when it settles. */
  pending: boolean;
  /** Invalidated while nothing was watching: read on the next activation. */
  dirty: boolean;
  failed: boolean;
  pushTimer: ReturnType<typeof setTimeout> | null;
}

export const EMPTY_USAGE_SNAPSHOT: ProviderUsageSnapshot = {
  accounts: [],
  overview: null,
  overviewDeviceName: null,
  loading: false,
  hasOnlineRunner: false,
  unreadableDeviceIds: [],
  currentByDevice: {},
  currentReadAtByDevice: {},
};

export class ProviderUsageStore {
  private readonly devices = new Map<string, DeviceState>();
  private runners: UsageRunner[] = [];
  private readonly listeners = new Set<() => void>();
  private visible = true;
  private generation = 0;
  private snapshot: ProviderUsageSnapshot = EMPTY_USAGE_SNAPSHOT;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private retainTimer: ReturnType<typeof setTimeout> | null = null;
  private running = 0;
  private readonly queue: string[] = [];
  private overview: UsageOverview | null = null;
  /** The runner that answered `overview`: it leaves with that runner. */
  private overviewSourceId: string | null = null;
  private overviewReadAtMs = 0;
  /** undefined until the owner says whose data this is. */
  private accountScope: string | undefined;
  private overviewInFlight = false;
  /** Aborted whenever the page stops watching; replaced when it starts again. */
  private watch = new AbortController();
  /** Called when the retained data is dropped, so the owner can release its listeners. */
  onRelease: (() => void) | null = null;

  constructor(private readonly deps: ProviderUsageStoreDeps) {}

  getSnapshot = (): ProviderUsageSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    const wasActive = this.isActive();
    this.listeners.add(listener);
    if (this.retainTimer !== null) {
      clearTimeout(this.retainTimer);
      this.retainTimer = null;
    }
    if (!wasActive && this.isActive()) this.activate();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size > 0) return;
      this.deactivate();
      // The one timer allowed after the page is gone: drop the retained readings.
      this.retainTimer = setTimeout(() => {
        this.retainTimer = null;
        this.reset();
        this.onRelease?.();
      }, USAGE_RETAIN_MS);
    };
  };

  /** Whether anything still needs this store's listeners (a mounted page or retained data). */
  isRetained(): boolean {
    return this.listeners.size > 0 || this.retainTimer !== null;
  }

  matchesRunners(runners: readonly UsageRunner[]): boolean {
    return sameUsageRunners(this.runners, runners);
  }

  projectSnapshot(runners: readonly UsageRunner[]): ProviderUsageSnapshot {
    return this.buildSnapshot(runners);
  }

  setRunners(runners: readonly UsageRunner[]): void {
    if (sameUsageRunners(this.runners, runners)) return;
    const next = runners.map((r) => ({ deviceId: r.deviceId, name: r.name, online: r.online }));
    const wasOnline = new Set(this.runners.filter((r) => r.online).map((r) => r.deviceId));
    this.runners = next;
    const known = new Set(next.map((r) => r.deviceId));
    for (const [deviceId, state] of this.devices) {
      if (known.has(deviceId)) continue;
      // A computer that left the account takes its accounts with it.
      if (state.pushTimer !== null) clearTimeout(state.pushTimer);
      this.devices.delete(deviceId);
    }
    if (this.overviewSourceId !== null && !known.has(this.overviewSourceId)) {
      // ...and the summary it answered; another runner is asked on this pass.
      this.overview = null;
      this.overviewSourceId = null;
      this.overviewReadAtMs = 0;
    }
    for (const runner of next) {
      if (!runner.online || wasOnline.has(runner.deviceId)) continue;
      // Back online: notifications may have been missed while it was away.
      const state = this.devices.get(runner.deviceId);
      if (state) state.dirty = true;
    }
    this.publish();
    if (this.isActive()) this.refreshStale();
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    const wasActive = this.isActive();
    this.visible = visible;
    if (!wasActive && this.isActive()) this.activate();
    else if (wasActive && !this.isActive()) this.deactivate();
  }

  /** A runner announced that a quota or its account list changed. */
  notifyChanged(deviceId: string): void {
    if (!this.runners.some((r) => r.deviceId === deviceId && r.online)) return;
    const state = this.stateOf(deviceId);
    if (!this.isActive()) {
      state.dirty = true;
      return;
    }
    if (state.inFlight) {
      state.pending = true;
      return;
    }
    this.scheduleChangeRead(deviceId, state);
  }

  private scheduleChangeRead(deviceId: string, state: DeviceState): void {
    if (state.pushTimer !== null) return;
    const sinceLast = this.deps.now() - state.startedAtMs;
    const delay = Math.max(USAGE_PUSH_MERGE_MS, USAGE_PUSH_MIN_GAP_MS - sinceLast);
    state.pushTimer = setTimeout(() => {
      state.pushTimer = null;
      this.enqueue(deviceId);
    }, delay);
  }

  getAccountScope(): string | undefined {
    return this.accountScope;
  }

  /**
   * Whose data the store holds (empty when signed out). A different scope than the one the
   * readings were taken under drops them at once.
   */
  setAccountScope(scope: string): void {
    const previous = this.accountScope;
    this.accountScope = scope;
    if (previous !== undefined && previous !== scope) this.reset();
  }

  /** Account switch or sign-out: nothing read for the previous account may be shown again. */
  reset(): void {
    this.generation += 1;
    for (const state of this.devices.values()) {
      if (state.pushTimer !== null) clearTimeout(state.pushTimer);
    }
    this.devices.clear();
    this.queue.length = 0;
    this.running = 0;
    this.overview = null;
    this.overviewSourceId = null;
    this.overviewReadAtMs = 0;
    this.overviewInFlight = false;
    this.publish();
    if (this.isActive()) this.refreshStale();
  }

  dispose(): void {
    this.listeners.clear();
    this.deactivate();
    if (this.retainTimer !== null) clearTimeout(this.retainTimer);
    this.retainTimer = null;
    this.reset();
  }

  private isActive(): boolean {
    return this.listeners.size > 0 && this.visible;
  }

  private stateOf(deviceId: string): DeviceState {
    let state = this.devices.get(deviceId);
    if (!state) {
      state = {
        read: null,
        startedAtMs: 0,
        inFlight: false,
        pending: false,
        dirty: false,
        failed: false,
        pushTimer: null,
      };
      this.devices.set(deviceId, state);
    }
    return state;
  }

  private activate(): void {
    if (this.watch.signal.aborted) this.watch = new AbortController();
    if (this.pollTimer === null) {
      this.pollTimer = setInterval(() => this.refreshStale(), USAGE_POLL_MS);
    }
    this.refreshStale();
  }

  private deactivate(): void {
    this.watch.abort();
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const state of this.devices.values()) {
      if (state.pushTimer === null) continue;
      clearTimeout(state.pushTimer);
      state.pushTimer = null;
      state.dirty = true;
    }
    for (const deviceId of this.queue.splice(0)) this.stateOf(deviceId).dirty = true;
  }

  /** Reads whatever is missing, invalidated or older than the runner's own cache. */
  private refreshStale(): void {
    const now = this.deps.now();
    for (const runner of this.runners) {
      if (!runner.online) continue;
      const state = this.stateOf(runner.deviceId);
      const due = state.startedAtMs === 0 || state.dirty || now - state.startedAtMs >= USAGE_POLL_MS;
      if (due) this.enqueue(runner.deviceId);
    }
    this.publish();
    if (
      this.deps.readOverview &&
      !this.overviewInFlight &&
      this.runners.some((runner) => runner.online) &&
      (this.overviewReadAtMs === 0 || now - this.overviewReadAtMs >= USAGE_OVERVIEW_POLL_MS)
    ) {
      void this.refreshOverview();
    }
  }

  private enqueue(deviceId: string): void {
    const state = this.stateOf(deviceId);
    if (state.inFlight) {
      state.pending = true;
      return;
    }
    if (!this.queue.includes(deviceId)) this.queue.push(deviceId);
    this.drain();
  }

  private drain(): void {
    while (this.running < DEVICE_FANOUT && this.queue.length > 0) {
      const deviceId = this.queue.shift()!;
      // It may have gone offline or left the account while waiting its turn.
      if (!this.runners.some((runner) => runner.deviceId === deviceId && runner.online)) continue;
      void this.readDevice(deviceId);
    }
  }

  private async readDevice(deviceId: string): Promise<void> {
    const state = this.stateOf(deviceId);
    const generation = this.generation;
    state.inFlight = true;
    state.pending = false;
    state.dirty = false;
    // This read starts after every change announced so far, so it also answers a change read
    // that was still waiting out its merge window.
    if (state.pushTimer !== null) {
      clearTimeout(state.pushTimer);
      state.pushTimer = null;
    }
    state.startedAtMs = this.deps.now();
    this.running += 1;
    const signal = this.watch.signal;
    let read: ProviderUsageDeviceRead | null = null;
    try {
      read = await this.deps.readDevice(deviceId, signal);
    } catch {
      read = null;
    }
    if (generation !== this.generation) return;
    this.running -= 1;
    state.inFlight = false;
    if (signal.aborted) {
      // Cut short because the page went away, not because the runner failed. Whatever came back
      // is not kept: the reader reports the requests it never sent as failed providers, and that
      // partial answer must not stand in for a finished read. Read again now if the page is
      // already back, otherwise when it returns.
      state.pending = false;
      if (this.isActive() && this.devices.get(deviceId) === state) {
        if (!this.queue.includes(deviceId)) this.queue.push(deviceId);
      } else {
        state.dirty = true;
      }
      this.drain();
      return;
    }
    if (this.devices.get(deviceId) === state) {
      if (read) {
        state.read = withRetainedFailures(read, state.read);
        state.failed = false;
      } else {
        state.failed = true;
      }
      this.publish();
      if (state.pending) {
        state.pending = false;
        // Not straight away: steady notifications must not turn into back-to-back reads.
        if (this.isActive()) this.scheduleChangeRead(deviceId, state);
        else state.dirty = true;
      }
    }
    this.drain();
  }

  /** One runner answers for the whole account; the next one is asked only when it cannot. */
  private async refreshOverview(): Promise<void> {
    const generation = this.generation;
    this.overviewInFlight = true;
    this.overviewReadAtMs = this.deps.now();
    const signal = this.watch.signal;
    let overview: UsageOverview | null = null;
    let sourceId: string | null = null;
    for (const runner of this.runners.filter((r) => r.online)) {
      // The page may have closed while the previous runner was answering.
      if (!this.isActive()) break;
      try {
        overview = (await this.deps.readOverview?.(runner.deviceId, signal)) ?? null;
      } catch {
        overview = null;
      }
      if (generation !== this.generation) return;
      // A runner removed while it was answering no longer speaks for the account.
      if (overview && !this.runners.some((r) => r.deviceId === runner.deviceId)) overview = null;
      if (overview) {
        sourceId = runner.deviceId;
        break;
      }
    }
    this.overviewInFlight = false;
    if (overview) {
      this.overview = overview;
      this.overviewSourceId = sourceId;
      this.publish();
    } else {
      // No runner had a summary yet (still collecting, or all too old): ask again on the next
      // regular poll instead of waiting out the summary's own, longer interval.
      this.overviewReadAtMs = 0;
      // Unless the page only stepped away mid-read and is already back: ask again now.
      if (signal.aborted && this.isActive()) void this.refreshOverview();
    }
  }

  private buildSnapshot(runners: readonly UsageRunner[]): ProviderUsageSnapshot {
    const now = this.deps.now();
    const accounts: UsageAccount[] = [];
    const unreadableDeviceIds: string[] = [];
    const currentByDevice: Record<string, UsageAccount[]> = {};
    const currentReadAtByDevice: Record<string, number> = {};
    let loading = false;
    let hasOnlineRunner = false;
    for (const runner of runners) {
      const state = this.devices.get(runner.deviceId);
      if (runner.online) {
        hasOnlineRunner = true;
        if (!state?.read && !state?.failed) loading = true;
        if (state?.failed && !state.read) unreadableDeviceIds.push(runner.deviceId);
      }
      if (!state?.read) continue;
      if (runner.online && !state.failed && now - state.read.readAtMs <= USAGE_CURRENT_MS) {
        currentByDevice[runner.deviceId] = state.read.accounts.filter((account) => account.lastSeenAtMs == null);
        currentReadAtByDevice[runner.deviceId] = state.read.readAtMs;
      }
      const device = { id: runner.deviceId, name: runner.name };
      for (const account of state.read.accounts) {
        const named = { ...account, devices: [device] };
        const current = runner.online && !state.failed;
        const seenAtMs = account.lastSeenAtMs ?? (current ? null : state.read.readAtMs);
        accounts.push(seenAtMs === null ? named : retainedUsageAccount(named, seenAtMs, now));
      }
    }
    const overviewSource =
      this.overviewSourceId !== null
        ? runners.find((runner) => runner.deviceId === this.overviewSourceId)
        : undefined;
    const overview = overviewSource ? this.overview : null;
    return {
      accounts: mergeUsageAccounts(accounts),
      overview,
      overviewDeviceName: overview?.scope === 'local' ? (overviewSource?.name ?? null) : null,
      loading,
      hasOnlineRunner,
      unreadableDeviceIds,
      currentByDevice,
      currentReadAtByDevice,
    };
  }

  private publish(): void {
    this.snapshot = this.buildSnapshot(this.runners);
    for (const listener of [...this.listeners]) listener();
  }
}

export function sameUsageRunners(left: readonly UsageRunner[], right: readonly UsageRunner[]): boolean {
  return (
    left.length === right.length &&
    left.every((runner, index) => {
      const other = right[index]!;
      return other.deviceId === runner.deviceId && other.name === runner.name && other.online === runner.online;
    })
  );
}

/**
 * A provider whose reading failed this time keeps the cards it had, dated by the read that
 * actually produced them so they show as an older reading rather than a current one.
 */
function withRetainedFailures(
  read: ProviderUsageDeviceRead,
  previous: ProviderUsageDeviceRead | null,
): ProviderUsageDeviceRead {
  if (!previous || read.failedProviderIds.length === 0) return read;
  const failed = new Set(read.failedProviderIds);
  const pluginsFailed = failed.has(PLUGIN_ENGINE_LIST_FAILED);
  const kept = previous.accounts
    .filter((account) => failed.has(account.providerId) || (pluginsFailed && account.family === 'plugin'))
    .map((account) => ({ ...account, lastSeenAtMs: account.lastSeenAtMs ?? previous.readAtMs }));
  return kept.length > 0 ? { ...read, accounts: [...read.accounts, ...kept] } : read;
}
