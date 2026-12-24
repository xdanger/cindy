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
export const USAGE_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const DEVICE_FANOUT = 3;
const MAX_TIMEOUT_MS = 2_147_483_647;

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
  overviewDeviceName: string | null;
  overviewSourceName: string | null;
  loading: boolean;
  hasOnlineRunner: boolean;
  unreadableDeviceIds: string[];
  currentByDevice: Readonly<Record<string, readonly UsageAccount[]>>;
  currentReadAtByDevice: Readonly<Record<string, number>>;
}

export interface ProviderUsageCacheState {
  devices: Record<string, ProviderUsageDeviceRead>;
  overview: UsageOverview | null;
  overviewSourceId: string | null;
  overviewReadAtMs: number;
}

export interface ProviderUsageCachePort {
  load(scope: string, nowMs?: number): ProviderUsageCacheState | null;
  saveDevice(scope: string, read: ProviderUsageDeviceRead, writeToken?: unknown, nowMs?: number): void;
  saveOverview(
    scope: string,
    overview: UsageOverview,
    sourceId: string,
    readAtMs: number,
    writeToken?: unknown,
    nowMs?: number,
  ): void;
  removeDevice?(scope: string, deviceId: string): void;
  captureWriteToken?(scope: string): unknown;
  subscribe?(scope: string, onChange: () => void): () => void;
}

export interface ProviderUsageStoreDeps {
  readDevice(deviceId: string, signal: AbortSignal): Promise<ProviderUsageDeviceRead>;
  readOverview?(deviceId: string, signal: AbortSignal): Promise<UsageOverview | null>;
  cache?: ProviderUsageCachePort;
  now(): number;
}

interface DeviceState {
  read: ProviderUsageDeviceRead | null;
  startedAtMs: number;
  inFlight: boolean;
  pending: boolean;
  dirty: boolean;
  failed: boolean;
  pushNotifiedAtMs: number;
  pushTimer: ReturnType<typeof setTimeout> | null;
}

export const EMPTY_USAGE_SNAPSHOT: ProviderUsageSnapshot = {
  accounts: [],
  overview: null,
  overviewDeviceName: null,
  overviewSourceName: null,
  loading: false,
  hasOnlineRunner: false,
  unreadableDeviceIds: [],
  currentByDevice: {},
  currentReadAtByDevice: {},
};

export class ProviderUsageStore {
  private readonly devices = new Map<string, DeviceState>();
  private readonly seenOnline = new Set<string>();
  private runners: UsageRunner[] = [];
  private readonly listeners = new Set<() => void>();
  private overviewDemand = 0;
  private visible = true;
  private generation = 0;
  private snapshot: ProviderUsageSnapshot = EMPTY_USAGE_SNAPSHOT;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private retainTimer: ReturnType<typeof setTimeout> | null = null;
  private cacheUnsub: (() => void) | null = null;
  private running = 0;
  private readonly queue: string[] = [];
  private overview: UsageOverview | null = null;
  private overviewSourceId: string | null = null;
  private overviewReadAtMs = 0;
  private overviewRetryAtMs = 0;
  private accountScope: string | undefined;
  private overviewInFlight = false;
  private watch = new AbortController();
  onRelease: (() => void) | null = null;

  constructor(private readonly deps: ProviderUsageStoreDeps) {}

  getSnapshot = (): ProviderUsageSnapshot => this.snapshot;

  subscribe = (listener: () => void, opts?: { overview?: boolean }): (() => void) => {
    const wantsOverview = opts?.overview !== false;
    const wasActive = this.isActive();
    const hadOverviewDemand = this.overviewDemand > 0;
    this.listeners.add(listener);
    if (wantsOverview) this.overviewDemand += 1;
    if (this.retainTimer !== null) {
      clearTimeout(this.retainTimer);
      this.retainTimer = null;
    }
    if (!wasActive && this.isActive()) this.activate();
    else if (wantsOverview && !hadOverviewDemand && this.isActive()) this.refreshStale();
    let unsubscribed = false;
    return () => {
      if (unsubscribed) return;
      unsubscribed = true;
      this.listeners.delete(listener);
      if (wantsOverview) this.overviewDemand = Math.max(0, this.overviewDemand - 1);
      if (this.listeners.size > 0) {
        if (this.isActive()) this.scheduleNextPoll();
        return;
      }
      this.deactivate();
      if (this.accountScope === '') {
        this.clearInMemory();
        this.onRelease?.();
        return;
      }
      this.retainTimer = setTimeout(() => {
        this.retainTimer = null;
        this.clearInMemory();
        this.onRelease?.();
      }, USAGE_RETAIN_MS);
    };
  };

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
    const wasKnown = new Set(this.runners.map((r) => r.deviceId));
    for (const id of wasOnline) this.seenOnline.add(id);
    this.runners = next;
    const onlineNext = new Set(next.filter((r) => r.online).map((r) => r.deviceId));
    for (const [deviceId, state] of this.devices) {
      if (onlineNext.has(deviceId)) continue;
      if (state.pushTimer !== null) {
        clearTimeout(state.pushTimer);
        state.pushTimer = null;
        state.dirty = true;
      }
      const queuedIdx = this.queue.indexOf(deviceId);
      if (queuedIdx >= 0) {
        this.queue.splice(queuedIdx, 1);
        state.dirty = true;
      }
    }
    let anyNewlyOnline = false;
    for (const runner of next) {
      if (!runner.online) continue;
      const becameOnline = !wasOnline.has(runner.deviceId);
      if (becameOnline) {
        anyNewlyOnline = true;
        if (wasKnown.has(runner.deviceId) && this.seenOnline.has(runner.deviceId)) {
          const state = this.devices.get(runner.deviceId);
          if (state) state.dirty = true;
        }
      }
      this.seenOnline.add(runner.deviceId);
    }
    if (anyNewlyOnline) {
      this.overviewRetryAtMs = 0;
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

  notifyChanged(deviceId: string): void {
    if (!this.runners.some((r) => r.deviceId === deviceId && r.online)) return;
    const state = this.stateOf(deviceId);
    state.pushNotifiedAtMs = this.deps.now();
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

  forgetDevice(deviceId: string): void {
    this.seenOnline.delete(deviceId);
    const state = this.devices.get(deviceId);
    if (state) {
      if (state.pushTimer !== null) clearTimeout(state.pushTimer);
      this.devices.delete(deviceId);
    }
    const queuedIdx = this.queue.indexOf(deviceId);
    if (queuedIdx >= 0) this.queue.splice(queuedIdx, 1);
    let changed = Boolean(state);
    if (this.overviewSourceId === deviceId) {
      this.overview = null;
      this.overviewSourceId = null;
      this.overviewReadAtMs = 0;
      this.overviewRetryAtMs = 0;
      changed = true;
    }
    if (this.accountScope) {
      this.deps.cache?.removeDevice?.(this.accountScope, deviceId);
    }
    if (changed) {
      this.publish();
      if (this.isActive()) this.refreshStale();
    }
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

  setAccountScope(scope: string): void {
    if (scope === this.accountScope) return;
    const previous = this.accountScope;
    const wasActive = this.isActive();
    this.accountScope = scope;
    const nextActive = this.isActive();
    if (wasActive && !nextActive) {
      this.deactivate();
      this.clearInMemory();
      return;
    }
    if (!wasActive && nextActive) {
      if (previous !== undefined) this.clearInMemory();
      this.pullFromCache(false, false);
      this.activate();
      return;
    }
    if (wasActive && nextActive) {
      this.unsubscribeCache();
      if (previous !== undefined) {
        this.watch.abort();
        this.watch = new AbortController();
        this.clearPollTimer();
        this.clearInMemory();
      }
      this.pullFromCache(false, false);
      this.subscribeCache();
      this.refreshStale();
      return;
    }
    if (previous !== undefined) this.clearInMemory();
    if (scope === '') {
      if (this.retainTimer !== null) {
        clearTimeout(this.retainTimer);
        this.retainTimer = null;
        this.onRelease?.();
      }
      return;
    }
    this.pullFromCache(false, false);
    this.publish();
  }

  reset(): void {
    this.clearInMemory();
    if (this.isActive()) this.refreshStale();
  }

  dispose(): void {
    this.listeners.clear();
    this.overviewDemand = 0;
    this.deactivate();
    if (this.retainTimer !== null) clearTimeout(this.retainTimer);
    this.retainTimer = null;
    this.clearInMemory();
  }

  private clearInMemory(): void {
    this.generation += 1;
    for (const state of this.devices.values()) {
      if (state.pushTimer !== null) clearTimeout(state.pushTimer);
    }
    this.devices.clear();
    this.seenOnline.clear();
    this.queue.length = 0;
    this.running = 0;
    this.overview = null;
    this.overviewSourceId = null;
    this.overviewReadAtMs = 0;
    this.overviewRetryAtMs = 0;
    this.overviewInFlight = false;
    this.publish();
  }

  private isActive(): boolean {
    return this.listeners.size > 0 && this.visible && this.accountScope !== '';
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
        pushNotifiedAtMs: 0,
        pushTimer: null,
      };
      this.devices.set(deviceId, state);
    }
    return state;
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private subscribeCache(): void {
    this.unsubscribeCache();
    if (!this.deps.cache?.subscribe || !this.accountScope) return;
    const scope = this.accountScope;
    this.cacheUnsub = this.deps.cache.subscribe(scope, () => {
      if (this.accountScope !== scope || !this.isActive()) return;
      if (this.pullFromCache(true, true)) {
        this.publish();
      }
    });
  }

  private unsubscribeCache(): void {
    if (this.cacheUnsub) {
      this.cacheUnsub();
      this.cacheUnsub = null;
    }
  }

  private pruneExpiredInMemory(now: number): boolean {
    let changed = false;
    for (const [deviceId, state] of this.devices) {
      if (!state.read) continue;
      if (now - state.read.readAtMs > USAGE_CACHE_MAX_AGE_MS) {
        state.read = null;
        if (!state.inFlight) state.startedAtMs = 0;
        if (!state.inFlight && !state.failed && state.pushTimer === null && !this.queue.includes(deviceId)) {
          this.devices.delete(deviceId);
        }
        changed = true;
        continue;
      }
      const pruned = pruneExpiredRetainedAccounts(state.read, now);
      if (pruned !== state.read) {
        state.read = pruned;
        changed = true;
      }
    }
    if (
      this.overview !== null &&
      this.overviewReadAtMs > 0 &&
      now - this.overviewReadAtMs > USAGE_CACHE_MAX_AGE_MS
    ) {
      this.overview = null;
      this.overviewSourceId = null;
      this.overviewReadAtMs = 0;
      changed = true;
    }
    return changed;
  }

  private pullFromCache(fromExternalSync: boolean, clearIfEmpty: boolean): boolean {
    const now = this.deps.now();
    let changed = this.pruneExpiredInMemory(now);
    if (!this.deps.cache || !this.accountScope) return changed;
    const cached = this.deps.cache.load(this.accountScope, now);
    if (!cached) {
      if (clearIfEmpty && (this.devices.size > 0 || this.overview !== null)) {
        this.clearInMemory();
        if (this.isActive()) this.scheduleNextPoll();
        return false;
      }
      return changed;
    }
    for (const [deviceId, rawRead] of Object.entries(cached.devices)) {
      const ageMs = now - rawRead.readAtMs;
      if (ageMs > USAGE_CACHE_MAX_AGE_MS) continue;
      const read = pruneExpiredRetainedAccounts(rawRead, now);
      const existing = this.devices.get(deviceId);
      const incomingIsFuture = read.readAtMs > now;
      if (existing?.read) {
        const existingReadAt = existing.read.readAtMs;
        const existingIsFuture = existingReadAt > now;
        if (!existingIsFuture && (incomingIsFuture || existingReadAt >= read.readAtMs)) continue;
        if (existingIsFuture && incomingIsFuture && existingReadAt >= read.readAtMs) continue;
      }
      const state = this.stateOf(deviceId);
      state.read = read;
      state.failed = false;
      if (state.startedAtMs === 0 || (!incomingIsFuture && read.readAtMs > state.startedAtMs)) {
        state.startedAtMs = read.readAtMs;
      }
      if (!fromExternalSync || (!incomingIsFuture && read.readAtMs >= state.pushNotifiedAtMs)) {
        state.dirty = false;
        if (state.pushTimer !== null) {
          clearTimeout(state.pushTimer);
          state.pushTimer = null;
        }
        if (fromExternalSync && ageMs >= 0 && ageMs < USAGE_POLL_MS) {
          const queuedIdx = this.queue.indexOf(deviceId);
          if (queuedIdx >= 0) this.queue.splice(queuedIdx, 1);
        }
      }
      changed = true;
    }
    if (
      cached.overview &&
      cached.overviewSourceId &&
      cached.overviewReadAtMs > 0 &&
      now - cached.overviewReadAtMs <= USAGE_CACHE_MAX_AGE_MS
    ) {
      const incomingOverviewFuture = cached.overviewReadAtMs > now;
      const currentOverviewFuture = this.overviewReadAtMs > now;
      const acceptOverview =
        this.overviewReadAtMs === 0 ||
        (currentOverviewFuture && !incomingOverviewFuture) ||
        (currentOverviewFuture === incomingOverviewFuture && cached.overviewReadAtMs > this.overviewReadAtMs);
      if (acceptOverview) {
        this.overview = cached.overview;
        this.overviewSourceId = cached.overviewSourceId;
        this.overviewReadAtMs = cached.overviewReadAtMs;
        this.overviewRetryAtMs = 0;
        changed = true;
      }
    }
    if (changed && this.isActive()) {
      this.scheduleNextPoll();
    }
    return changed;
  }

  private activate(): void {
    if (this.watch.signal.aborted) this.watch = new AbortController();
    this.pullFromCache(true, false);
    this.subscribeCache();
    this.refreshStale();
  }

  private deactivate(): void {
    this.watch.abort();
    this.clearPollTimer();
    this.unsubscribeCache();
    for (const state of this.devices.values()) {
      if (state.pushTimer === null) continue;
      clearTimeout(state.pushTimer);
      state.pushTimer = null;
      state.dirty = true;
    }
    for (const deviceId of this.queue.splice(0)) this.stateOf(deviceId).dirty = true;
  }

  private scheduleNextPoll(): void {
    this.clearPollTimer();
    if (!this.isActive()) return;
    const now = this.deps.now();
    let earliestDue = Infinity;
    let hasOnline = false;
    for (const runner of this.runners) {
      const state = this.devices.get(runner.deviceId);
      if (runner.online) {
        hasOnline = true;
        if (!state) {
          const dueAt = now + USAGE_POLL_MS;
          if (dueAt < earliestDue) earliestDue = dueAt;
        } else if (!state.inFlight && !this.queue.includes(runner.deviceId) && state.startedAtMs > 0) {
          const dueAt = state.startedAtMs + USAGE_POLL_MS;
          if (dueAt < earliestDue) earliestDue = dueAt;
        }
      }
      if (state?.read && (!runner.online || !state.inFlight)) {
        if (!runner.online) {
          const expireAt = state.read.readAtMs + USAGE_CACHE_MAX_AGE_MS + 1;
          if (expireAt > now && expireAt < earliestDue) earliestDue = expireAt;
        }
        for (const account of state.read.accounts) {
          if (account.lastSeenAtMs != null) {
            const retainedExpireAt = account.lastSeenAtMs + USAGE_CACHE_MAX_AGE_MS + 1;
            if (retainedExpireAt > now && retainedExpireAt < earliestDue) earliestDue = retainedExpireAt;
          }
          for (const window of account.windows) {
            if (window.resetsAtMs !== null && window.resetsAtMs > now && window.resetsAtMs < earliestDue) {
              earliestDue = window.resetsAtMs;
            }
          }
        }
      }
    }
    if (hasOnline && this.overviewDemand > 0 && this.deps.readOverview && !this.overviewInFlight) {
      if (this.overviewRetryAtMs > now && this.overviewRetryAtMs <= now + USAGE_POLL_MS) {
        if (this.overviewRetryAtMs < earliestDue) earliestDue = this.overviewRetryAtMs;
      } else if (
        this.overviewReadAtMs > 0 &&
        this.overviewSourceId !== null &&
        this.runners.some((runner) => runner.deviceId === this.overviewSourceId)
      ) {
        const overviewDueAt = this.overviewReadAtMs + USAGE_OVERVIEW_POLL_MS;
        if (overviewDueAt < earliestDue) earliestDue = overviewDueAt;
      }
    } else if (this.overview !== null && this.overviewReadAtMs > 0) {
      const overviewExpireAt = this.overviewReadAtMs + USAGE_CACHE_MAX_AGE_MS + 1;
      if (overviewExpireAt > now && overviewExpireAt < earliestDue) earliestDue = overviewExpireAt;
    }
    if (!Number.isFinite(earliestDue)) return;
    const delayMs = Math.min(MAX_TIMEOUT_MS, Math.max(1, earliestDue - now));
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      if (this.isActive()) this.refreshStale();
    }, delayMs);
  }

  private refreshStale(): void {
    const now = this.deps.now();
    this.pruneExpiredInMemory(now);
    for (const runner of this.runners) {
      if (!runner.online) continue;
      const state = this.stateOf(runner.deviceId);
      const age = now - state.startedAtMs;
      const windowReset = state.read !== null && hasWindowResetSince(state.read, state.startedAtMs, now);
      const due = state.startedAtMs === 0 || state.dirty || age < 0 || age >= USAGE_POLL_MS || windowReset;
      if (due) this.enqueue(runner.deviceId);
    }
    this.publish();
    const hasOverviewRunner =
      this.overviewSourceId !== null &&
      this.runners.some((runner) => runner.deviceId === this.overviewSourceId);
    const retryBackoffActive =
      this.overviewRetryAtMs > now && this.overviewRetryAtMs <= now + USAGE_POLL_MS;
    const overviewAge = now - this.overviewReadAtMs;
    const overviewDue =
      !retryBackoffActive &&
      (!hasOverviewRunner ||
        this.overviewReadAtMs === 0 ||
        overviewAge < 0 ||
        overviewAge >= USAGE_OVERVIEW_POLL_MS);
    if (
      this.overviewDemand > 0 &&
      this.deps.readOverview &&
      !this.overviewInFlight &&
      this.runners.some((runner) => runner.online) &&
      overviewDue
    ) {
      void this.refreshOverview();
    }
    this.scheduleNextPoll();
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
      if (!this.runners.some((runner) => runner.deviceId === deviceId && runner.online)) continue;
      void this.readDevice(deviceId);
    }
  }

  private async readDevice(deviceId: string): Promise<void> {
    const state = this.stateOf(deviceId);
    const generation = this.generation;
    const scope = this.accountScope;
    const writeToken = scope ? this.deps.cache?.captureWriteToken?.(scope) : undefined;
    state.inFlight = true;
    state.pending = false;
    state.dirty = false;
    if (state.pushTimer !== null) {
      clearTimeout(state.pushTimer);
      state.pushTimer = null;
    }
    const startedAtMs = this.deps.now();
    state.startedAtMs = startedAtMs;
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
      state.pending = false;
      if (
        this.isActive() &&
        this.devices.get(deviceId) === state &&
        this.runners.some((runner) => runner.deviceId === deviceId && runner.online)
      ) {
        if (!this.queue.includes(deviceId)) this.queue.push(deviceId);
      } else {
        state.dirty = true;
      }
      this.drain();
      this.scheduleNextPoll();
      return;
    }
    if (this.devices.get(deviceId) === state) {
      const now = this.deps.now();
      const currentReadAtMs = state.read?.readAtMs ?? 0;
      const currentIsFuture = currentReadAtMs > now;
      if (read) {
        if (currentIsFuture || read.readAtMs >= currentReadAtMs) {
          const merged = withRetainedFailures(read, state.read);
          state.read = merged;
          state.failed = false;
          if (scope && this.accountScope === scope) {
            this.deps.cache?.saveDevice(scope, merged, writeToken, now);
          }
          if (
            hasWindowResetSince(merged, startedAtMs, now) ||
            (state.pushNotifiedAtMs > 0 && state.pushNotifiedAtMs <= startedAtMs && merged.readAtMs < state.pushNotifiedAtMs)
          ) {
            state.pending = true;
          }
          this.publish();
        }
      } else if (currentIsFuture || currentReadAtMs <= startedAtMs) {
        state.failed = true;
        this.publish();
      }
      if (state.pending) {
        state.pending = false;
        if (
          this.isActive() &&
          this.runners.some((runner) => runner.deviceId === deviceId && runner.online)
        ) {
          this.scheduleChangeRead(deviceId, state);
        } else {
          state.dirty = true;
        }
      }
    }
    this.drain();
    this.scheduleNextPoll();
  }

  private async refreshOverview(): Promise<void> {
    const generation = this.generation;
    const scope = this.accountScope;
    const writeToken = scope ? this.deps.cache?.captureWriteToken?.(scope) : undefined;
    this.overviewInFlight = true;
    const startedAtMs = this.deps.now();
    const signal = this.watch.signal;
    let overview: UsageOverview | null = null;
    let sourceId: string | null = null;
    for (const runner of this.runners.filter((r) => r.online)) {
      if (!this.isActive() || this.overviewDemand <= 0) break;
      try {
        overview = (await this.deps.readOverview?.(runner.deviceId, signal)) ?? null;
      } catch {
        overview = null;
      }
      if (generation !== this.generation) return;
      if (overview && !this.runners.some((r) => r.deviceId === runner.deviceId)) overview = null;
      if (overview) {
        sourceId = runner.deviceId;
        break;
      }
    }
    this.overviewInFlight = false;
    if (signal.aborted) {
      if (this.isActive()) this.refreshStale();
      return;
    }
    const now = this.deps.now();
    const currentIsFuture = this.overviewReadAtMs > now;
    const superseded = !currentIsFuture && this.overviewReadAtMs > startedAtMs;
    if (overview && sourceId) {
      if (!superseded) {
        this.overview = overview;
        this.overviewSourceId = sourceId;
        this.overviewReadAtMs = now;
        this.overviewRetryAtMs = 0;
        if (scope && this.accountScope === scope) {
          this.deps.cache?.saveOverview(scope, overview, sourceId, now, writeToken, now);
        }
        this.publish();
      }
      if (this.isActive()) this.scheduleNextPoll();
    } else {
      if (!superseded) {
        this.overviewRetryAtMs = startedAtMs + USAGE_POLL_MS;
      }
      if (this.isActive()) this.scheduleNextPoll();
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
      const read = state?.read && now - state.read.readAtMs <= USAGE_CACHE_MAX_AGE_MS ? state.read : null;
      if (runner.online) {
        hasOnlineRunner = true;
        if (!read && !state?.failed) loading = true;
        if (state?.failed && !read) unreadableDeviceIds.push(runner.deviceId);
      }
      if (!read) continue;
      const ageMs = now - read.readAtMs;
      const fresh = ageMs >= 0 && ageMs <= USAGE_CURRENT_MS;
      const current = runner.online && !state!.failed && fresh;
      if (current) {
        currentByDevice[runner.deviceId] = read.accounts.filter((account) => account.lastSeenAtMs == null);
        currentReadAtByDevice[runner.deviceId] = read.readAtMs;
      }
      const device = { id: runner.deviceId, name: runner.name };
      for (const account of read.accounts) {
        if (account.lastSeenAtMs != null && now - account.lastSeenAtMs > USAGE_CACHE_MAX_AGE_MS) continue;
        const named = { ...account, devices: [device] };
        const seenAtMs = account.lastSeenAtMs ?? (current ? null : read.readAtMs);
        accounts.push(seenAtMs === null ? named : retainedUsageAccount(named, seenAtMs, now));
      }
    }
    const overviewSource =
      this.overviewSourceId !== null
        ? runners.find((runner) => runner.deviceId === this.overviewSourceId)
        : undefined;
    const overviewFresh =
      this.overviewReadAtMs === 0 || now - this.overviewReadAtMs <= USAGE_CACHE_MAX_AGE_MS;
    const overview = overviewSource && overviewFresh ? this.overview : null;
    return {
      accounts: mergeUsageAccounts(accounts),
      overview,
      overviewDeviceName: overview?.scope === 'local' ? (overviewSource?.name ?? null) : null,
      overviewSourceName: overview ? (overviewSource?.name ?? null) : null,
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

function pruneExpiredRetainedAccounts(read: ProviderUsageDeviceRead, nowMs: number): ProviderUsageDeviceRead {
  const accounts = read.accounts.filter(
    (account) => account.lastSeenAtMs == null || nowMs - account.lastSeenAtMs <= USAGE_CACHE_MAX_AGE_MS,
  );
  return accounts.length === read.accounts.length ? read : { ...read, accounts };
}

function hasWindowResetSince(read: ProviderUsageDeviceRead, sinceMs: number, nowMs: number): boolean {
  for (const account of read.accounts) {
    if (account.lastSeenAtMs != null) continue;
    for (const window of account.windows) {
      if (window.resetsAtMs !== null && window.resetsAtMs > sinceMs && window.resetsAtMs <= nowMs) {
        return true;
      }
    }
  }
  return false;
}

function withRetainedFailures(
  read: ProviderUsageDeviceRead,
  previous: ProviderUsageDeviceRead | null,
): ProviderUsageDeviceRead {
  if (!previous || read.failedProviderIds.length === 0) return read;
  const failed = new Set(read.failedProviderIds);
  const pluginsFailed = failed.has(PLUGIN_ENGINE_LIST_FAILED);
  const kept = previous.accounts
    .filter((account) => {
      if (!failed.has(account.providerId) && !(pluginsFailed && account.family === 'plugin')) return false;
      const seenAt = account.lastSeenAtMs ?? previous.readAtMs;
      return read.readAtMs - seenAt <= USAGE_CACHE_MAX_AGE_MS;
    })
    .map((account) => ({ ...account, lastSeenAtMs: account.lastSeenAtMs ?? previous.readAtMs }));
  return kept.length > 0 ? { ...read, accounts: [...read.accounts, ...kept] } : read;
}
