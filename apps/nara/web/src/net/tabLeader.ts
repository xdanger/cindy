/**
 * Cross-tab sticky single-leader coordinator for Nara.
 *
 * All same-origin browser windows/tabs share one `localStorage` deviceId and Agent-Net identity.
 * Rather than kicking the previous tab on every newly opened window, Nara uses a **sticky leader**:
 * - The first tab becomes the `leader` and owns the single WebSocket / Agent-Net / WebRTC hub.
 * - Additional windows join immediately as `standby` (followers) and proxy all RPCs/events
 *   through the leader over `BroadcastChannel`, so every window stays live and identical.
 * - On secure origins (HTTPS / localhost), leadership is backed by `navigator.locks` (Web Locks):
 *   background tab timer throttling can never falsely expire the lease, and closing or crashing
 *   the leader transfers ownership instantaneously to a surviving window.
 * - On non-secure HTTP LAN/Tailscale dev origins where `navigator.locks` is unavailable,
 *   coordination falls back cleanly to `BroadcastChannel` + `localStorage` lease heartbeats.
 */
import { randomUuid } from './browserCrypto';

export type TabLeadershipState = 'leader' | 'standby';

export interface TabLeaseRecord {
  tabId: string;
  updatedAt: number;
  webLock?: boolean;
  hub?: boolean;
  buildVersion?: string;
  buildAt?: number;
  runtimeVersion?: string;
}

interface UpgradeIntentRecord {
  tabId: string;
  buildVersion: string;
  buildAt: number;
  runtimeVersion?: string;
  expiresAt: number;
}

type LeaderMessage =
  | { type: 'claim'; tabId: string; at: number; buildVersion?: string; buildAt?: number; runtimeVersion?: string }
  | { type: 'release'; tabId: string; at: number }
  | { type: 'leader-announce'; tabId: string; at: number; buildVersion?: string; buildAt?: number; runtimeVersion?: string }
  | { type: 'who-is-leader'; tabId: string; at: number; buildVersion?: string; buildAt?: number; runtimeVersion?: string }
  | {
      type: 'upgrade-request';
      tabId: string;
      at: number;
      buildVersion: string;
      buildAt: number;
      runtimeVersion?: string;
      usingWebLocks: boolean;
    }
  | { type: 'upgrade-ack'; tabId: string; at: number; buildVersion?: string; buildAt?: number; runtimeVersion?: string };

const DEFAULT_CHANNEL_NAME = 'nara_tab_leader_v1';
const DEFAULT_STORAGE_KEY = 'nara_tab_leader_lease_v1';
const DEFAULT_LOCK_NAME = 'nara_tab_leader_lock_v1';
const DEFAULT_LEASE_TTL_MS = 8_000;
const DEFAULT_HEARTBEAT_MS = 2_500;
const UPGRADE_REQUEUE_DELAY_MS = 250;
const UPGRADE_YIELD_WINDOW_MS = 3_000;
const UPGRADE_DRAIN_WAIT_MS = 20_000;
const UPGRADE_CHALLENGER_RENEW_MS = 10_000;
const UPGRADE_RETRY_UNACKED_DELAY_MS = 5_000;
const MAX_UNACKED_UPGRADE_RETRIES = 2;
const MAX_ACKED_UPGRADE_RETRIES = 6;
const BUILD_VERSION_TIMESTAMP_RE = /^(?:[0-9a-f]{7,40}-)?(\d{13,15})$/i;

/**
 * Extracts the monotonic build timestamp (epoch ms) from production Nara build versions
 * (`<sha>-<epochMs>` or `<epochMs>`). Returns `null` for `'dev'` or non-timestamped strings
 * so dev/test tabs keep pure sticky-leader semantics without spurious takeovers.
 */
export function parseNaraBuildTimestamp(buildVersion: string | null | undefined): number | null {
  if (typeof buildVersion !== 'string') return null;
  const trimmed = buildVersion.trim();
  if (!trimmed || trimmed === 'dev') return null;
  const match = BUILD_VERSION_TIMESTAMP_RE.exec(trimmed);
  if (!match) return null;
  const ts = Number(match[1]);
  return Number.isSafeInteger(ts) && ts > 0 ? ts : null;
}

export interface TabLeaderOptions {
  tabId?: string;
  buildVersion?: string;
  /** Content hash of the persistent Shell/Runtime bundle; tabs sharing the same runtime never trigger leader yields. */
  runtimeVersion?: string;
  channelName?: string;
  storageKey?: string;
  lockName?: string;
  useWebLocks?: boolean;
  leaseTtlMs?: number;
  heartbeatMs?: number;
  now?: () => number;
  isVisible?: () => boolean;
  /**
   * Optional hook awaited before voluntarily yielding leadership to a newer build.
   * Return `false` (or resolve to `false`) if active work is still running and cannot
   * safely be interrupted yet; the leader will postpone yielding and retry cleanly.
   */
  beforeUpgradeYield?: () => Promise<boolean | void> | boolean | void;
}

function canUseWebLocks(override?: boolean): boolean {
  if (override === false) return false;
  if (typeof navigator === 'undefined') return false;
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  if (!locks || typeof locks.request !== 'function') return false;
  if (override === true) return true;
  // Require a browser secure context (`window.isSecureContext === true`) so headless Node
  // environments without a DOM window use the deterministic synchronous lease path unless opted in.
  if (typeof window === 'undefined' || window.isSecureContext !== true) return false;
  return true;
}

export class TabConnectionLeader {
  readonly tabId: string;
  private readonly buildVersion: string | null;
  private readonly buildAt: number | null;
  private readonly runtimeVersion: string | null;
  private readonly channelName: string;
  private readonly storageKey: string;
  private readonly upgradeIntentKey: string;
  private readonly lockName: string;
  private readonly useWebLocksOption: boolean | undefined;
  private readonly leaseTtlMs: number;
  private readonly heartbeatMs: number;
  private readonly nowFn: () => number;
  private readonly isVisibleFn: () => boolean;
  private readonly beforeUpgradeYieldFn: (() => Promise<boolean | void> | boolean | void) | undefined;

  private state: TabLeadershipState = 'standby';
  private leaderTabId: string | null = null;
  private leaderBuildVersion: string | null = null;
  private leaderBuildAt: number | null = null;
  private leaderRuntimeVersion: string | null = null;
  private active = false;
  private usingWebLocks = false;
  private channel: BroadcastChannel | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private upgradeRequeueTimer: ReturnType<typeof setTimeout> | null = null;
  private upgradeDrainRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private upgradeRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly upgradeChallengers = new Map<string, { buildAt: number; expiresAt: number }>();
  private pendingUpgradeYield = false;
  private lastUpgradeRequestTarget: string | null = null;
  private lastUpgradeRequestAt = 0;
  private upgradeRequestRetries = 0;
  private upgradeAckReceived = false;
  private listeners = new Set<(state: TabLeadershipState) => void>();
  private leaderListeners = new Set<(leaderTabId: string | null) => void>();
  private boundStorageHandler: ((e: StorageEvent) => void) | null = null;
  private boundVisibilityHandler: (() => void) | null = null;
  private boundPageShowHandler: ((e: PageTransitionEvent) => void) | null = null;
  private boundUnloadHandler: (() => void) | null = null;
  private released = false;

  // Web Locks lifecycle state
  private lockGeneration = 0;
  private lockAbortController: AbortController | null = null;
  private lockReleaseResolve: (() => void) | null = null;
  private activeLockRequestPromise: Promise<unknown> | null = null;
  private electionReadyPromise: Promise<TabLeadershipState> | null = null;

  constructor(opts: TabLeaderOptions = {}) {
    this.tabId = opts.tabId ?? randomUuid();
    const rawBuild = typeof opts.buildVersion === 'string' ? opts.buildVersion.trim() : '';
    this.buildVersion = rawBuild || null;
    this.buildAt = parseNaraBuildTimestamp(this.buildVersion);
    const rawRuntime = typeof opts.runtimeVersion === 'string' ? opts.runtimeVersion.trim() : '';
    this.runtimeVersion = rawRuntime && rawRuntime !== 'dev' ? rawRuntime : null;
    this.channelName = opts.channelName ?? DEFAULT_CHANNEL_NAME;
    this.storageKey = opts.storageKey ?? DEFAULT_STORAGE_KEY;
    this.upgradeIntentKey = `${this.storageKey}:upgrade`;
    this.lockName = opts.lockName ?? DEFAULT_LOCK_NAME;
    this.useWebLocksOption = opts.useWebLocks;
    this.leaseTtlMs = opts.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.nowFn = opts.now ?? (() => Date.now());
    this.isVisibleFn =
      opts.isVisible ??
      (() => (typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'));
    this.beforeUpgradeYieldFn = opts.beforeUpgradeYield;
  }

  getState(): TabLeadershipState {
    return this.state;
  }

  isLegacyLeader(): boolean {
    return this.state === 'standby' && this.isActiveLegacyLease(this.readLease());
  }

  async claimFromLegacy(): Promise<TabLeadershipState> {
    if (!this.active || this.released) return this.state;
    if (!this.isLegacyLeader()) return this.state;
    this.stopHeartbeat();
    if (this.usingWebLocks) {
      // Wait for any just-released Web Lock request promise to finalize in the LockManager.
      const prevLock = this.activeLockRequestPromise;
      if (prevLock) {
        await prevLock.catch(() => undefined);
      }
      if (!this.active || this.released) return this.state;
      return this.startWebLockElection();
    }
    this.claim();
    return this.state;
  }

  requestUpgradeHandoff(targetLeaderTabId?: string | null): boolean {
    if (!this.active || this.released || this.state === 'leader') return false;
    if (this.isLegacyLeader()) {
      void this.claimFromLegacy().catch(() => undefined);
      return true;
    }
    const lease = this.readLease();
    const target =
      targetLeaderTabId ??
      this.leaderTabId ??
      (lease && lease.tabId !== this.tabId ? lease.tabId : null);
    if (!target || target === this.tabId) {
      this.broadcast({
        type: 'who-is-leader',
        tabId: this.tabId,
        at: this.nowFn(),
        ...this.buildFields(),
      });
      return this.buildAt !== null && Boolean(this.buildVersion);
    }
    if (!this.usingWebLocks && this.isLiveWebLockLease(lease)) return false;
    const leaseMatchesTarget = lease?.tabId === target;
    const targetBuildAt =
      target === this.leaderTabId
        ? (this.leaderBuildAt ?? (leaseMatchesTarget ? (lease?.buildAt ?? null) : null))
        : leaseMatchesTarget
          ? (lease?.buildAt ?? null)
          : null;
    const targetBuildVersion =
      target === this.leaderTabId
        ? (this.leaderBuildVersion ?? (leaseMatchesTarget ? lease?.buildVersion : undefined))
        : leaseMatchesTarget
          ? lease?.buildVersion
          : undefined;
    const targetRuntimeVersion =
      target === this.leaderTabId
        ? (this.leaderRuntimeVersion ?? (leaseMatchesTarget ? lease?.runtimeVersion : undefined))
        : leaseMatchesTarget
          ? lease?.runtimeVersion
          : undefined;
    if (!this.isStrictlyNewerThan(targetBuildAt, targetBuildVersion, targetRuntimeVersion)) {
      return false;
    }
    if (
      this.usingWebLocks &&
      !this.lockAbortController &&
      !this.lockReleaseResolve &&
      !this.upgradeRequeueTimer
    ) {
      void this.startWebLockElection();
    }
    this.requestBuildUpgrade(target);
    return true;
  }

  getLeaderTabId(): string | null {
    if (this.state === 'leader') return this.tabId;
    if (this.leaderTabId) return this.leaderTabId;
    const lease = this.readLease();
    if (lease && (this.usingWebLocks || this.isLeaseFresh(lease))) {
      return lease.tabId;
    }
    return null;
  }

  getOwnBuildVersion(): string | null {
    return this.buildVersion;
  }

  getLeaderBuildVersion(): string | null {
    if (this.state === 'leader') return this.buildVersion;
    if (this.leaderBuildVersion) return this.leaderBuildVersion;
    const lease = this.readLease();
    if (
      lease &&
      lease.tabId !== this.tabId &&
      lease.buildVersion &&
      (this.usingWebLocks || this.isLeaseFresh(lease)) &&
      (!this.leaderTabId || lease.tabId === this.leaderTabId)
    ) {
      return lease.buildVersion;
    }
    return null;
  }

  /**
   * Resolves once initial leader election has settled (immediate on lease fallback;
   * waits one microtask for `navigator.locks` `ifAvailable` probe on secure origins).
   */
  waitForInitialElection(): Promise<TabLeadershipState> {
    return this.electionReadyPromise ?? Promise.resolve(this.state);
  }

  onChange(listener: (state: TabLeadershipState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onLeaderChange(listener: (leaderTabId: string | null) => void): () => void {
    this.leaderListeners.add(listener);
    return () => {
      this.leaderListeners.delete(listener);
    };
  }

  private setLeaderTabId(next: string | null): void {
    if (this.leaderTabId === next) return;
    this.leaderTabId = next;
    this.leaderBuildVersion = next === this.tabId ? this.buildVersion : null;
    this.leaderBuildAt = next === this.tabId ? this.buildAt : null;
    this.leaderRuntimeVersion = next === this.tabId ? this.runtimeVersion : null;
    this.clearUpgradeRequestState();
    for (const listener of [...this.leaderListeners]) {
      try {
        listener(next);
      } catch {
        // isolate listener errors
      }
    }
  }

  private noteLeaderBuild(
    tabId: string,
    buildVersion?: string,
    buildAt?: number,
    runtimeVersion?: string,
  ): void {
    if (tabId !== this.leaderTabId || tabId === this.tabId) return;
    const cleanVersion = typeof buildVersion === 'string' && buildVersion.trim() ? buildVersion.trim() : null;
    const parsedAt =
      typeof buildAt === 'number' && Number.isSafeInteger(buildAt) && buildAt > 0
        ? buildAt
        : parseNaraBuildTimestamp(cleanVersion);
    const cleanRuntime =
      typeof runtimeVersion === 'string' && runtimeVersion.trim() && runtimeVersion.trim() !== 'dev'
        ? runtimeVersion.trim()
        : null;
    if (cleanVersion !== null) {
      this.leaderBuildVersion = cleanVersion;
    }
    if (parsedAt !== null) {
      this.leaderBuildAt = parsedAt;
    }
    if (cleanRuntime !== null) {
      this.leaderRuntimeVersion = cleanRuntime;
    }
  }

  private buildFields(): { buildVersion?: string; buildAt?: number; runtimeVersion?: string } {
    return {
      ...(this.buildVersion ? { buildVersion: this.buildVersion } : {}),
      ...(this.buildAt !== null ? { buildAt: this.buildAt } : {}),
      ...(this.runtimeVersion ? { runtimeVersion: this.runtimeVersion } : {}),
    };
  }

  private isStrictlyNewerThan(
    otherBuildAt: number | null | undefined,
    otherBuildVersion?: string | null,
    otherRuntimeVersion?: string | null,
  ): boolean {
    if (this.buildAt === null) return false;
    // UI-only deploys share the exact same Shell/Runtime bundle hash; never force a leader
    // disconnect & reconnect when both tabs already run identical runtime code.
    if (this.runtimeVersion && otherRuntimeVersion && this.runtimeVersion === otherRuntimeVersion) {
      return false;
    }
    if (typeof otherBuildAt === 'number' && Number.isSafeInteger(otherBuildAt) && otherBuildAt > 0) {
      return this.buildAt > otherBuildAt;
    }
    const parsedOther = parseNaraBuildTimestamp(otherBuildVersion);
    if (parsedOther !== null) return this.buildAt > parsedOther;
    // Treat an unversioned pre-upgrade production hub tab as older than any timestamped build,
    // while keeping explicit `'dev'` tabs out of production upgrade takeovers.
    return otherBuildVersion !== 'dev';
  }

  private isChallengerNewer(
    challengerBuildAt: number | null | undefined,
    challengerRuntimeVersion?: string | null,
  ): challengerBuildAt is number {
    if (
      typeof challengerBuildAt !== 'number' ||
      !Number.isSafeInteger(challengerBuildAt) ||
      challengerBuildAt <= 0
    ) {
      return false;
    }
    if (this.buildVersion === 'dev') return false;
    if (
      this.runtimeVersion &&
      challengerRuntimeVersion &&
      this.runtimeVersion === challengerRuntimeVersion
    ) {
      return false;
    }
    if (this.buildAt === null) return true;
    return challengerBuildAt > this.buildAt;
  }

  private clearDeferredUpgrade(): void {
    this.upgradeChallengers.clear();
    this.pendingUpgradeYield = false;
  }

  private clearUpgradeRequeueTimer(): void {
    if (this.upgradeRequeueTimer) {
      clearTimeout(this.upgradeRequeueTimer);
      this.upgradeRequeueTimer = null;
    }
  }

  private clearUpgradeDrainRetryTimer(): void {
    if (this.upgradeDrainRetryTimer) {
      clearTimeout(this.upgradeDrainRetryTimer);
      this.upgradeDrainRetryTimer = null;
    }
  }

  private clearUpgradeRetryTimer(): void {
    if (this.upgradeRetryTimer) {
      clearTimeout(this.upgradeRetryTimer);
      this.upgradeRetryTimer = null;
    }
  }

  private clearUpgradeRequestState(): void {
    this.clearUpgradeRetryTimer();
    this.lastUpgradeRequestTarget = null;
    this.lastUpgradeRequestAt = 0;
    this.upgradeRequestRetries = 0;
    this.upgradeAckReceived = false;
  }

  private pruneExpiredUpgradeChallengers(): void {
    const now = this.nowFn();
    const rawIntent = this.readRawUpgradeIntent();
    for (const [tabId, entry] of this.upgradeChallengers.entries()) {
      if (rawIntent && rawIntent.tabId === tabId && rawIntent.expiresAt < entry.expiresAt) {
        entry.expiresAt = rawIntent.expiresAt;
      }
      if (now >= entry.expiresAt) {
        this.upgradeChallengers.delete(tabId);
      }
    }
  }

  private topUpgradeChallenger(): { tabId: string; buildAt: number; expiresAt: number } | null {
    this.pruneExpiredUpgradeChallengers();
    let best: { tabId: string; buildAt: number; expiresAt: number } | null = null;
    for (const [tabId, entry] of this.upgradeChallengers.entries()) {
      if (!this.isChallengerNewer(entry.buildAt)) continue;
      if (!best || entry.buildAt > best.buildAt || (entry.buildAt === best.buildAt && entry.expiresAt > best.expiresAt)) {
        best = { tabId, buildAt: entry.buildAt, expiresAt: entry.expiresAt };
      }
    }
    return best;
  }

  private readRawUpgradeIntent(): UpgradeIntentRecord | null {
    try {
      const raw = localStorage.getItem(this.upgradeIntentKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<UpgradeIntentRecord>;
      if (
        typeof parsed?.tabId === 'string' &&
        typeof parsed?.buildVersion === 'string' &&
        typeof parsed?.buildAt === 'number' &&
        Number.isSafeInteger(parsed.buildAt) &&
        parsed.buildAt > 0 &&
        typeof parsed?.expiresAt === 'number' &&
        Number.isFinite(parsed.expiresAt)
      ) {
        return {
          tabId: parsed.tabId,
          buildVersion: parsed.buildVersion,
          buildAt: parsed.buildAt,
          ...(typeof parsed.runtimeVersion === 'string' && parsed.runtimeVersion.trim()
            ? { runtimeVersion: parsed.runtimeVersion.trim() }
            : {}),
          expiresAt: parsed.expiresAt,
        };
      }
    } catch {
      // Ignore storage access failures
    }
    return null;
  }

  private readUpgradeIntent(): UpgradeIntentRecord | null {
    const raw = this.readRawUpgradeIntent();
    if (!raw || this.nowFn() >= raw.expiresAt) return null;
    return raw;
  }

  private writeUpgradeIntent(durationMs = UPGRADE_YIELD_WINDOW_MS): void {
    if (this.buildAt === null || !this.buildVersion) return;
    try {
      const existing = this.readUpgradeIntent();
      if (existing && existing.tabId !== this.tabId && existing.buildAt > this.buildAt) {
        return;
      }
      const record: UpgradeIntentRecord = {
        tabId: this.tabId,
        buildVersion: this.buildVersion,
        buildAt: this.buildAt,
        ...(this.runtimeVersion ? { runtimeVersion: this.runtimeVersion } : {}),
        expiresAt: this.nowFn() + durationMs,
      };
      localStorage.setItem(this.upgradeIntentKey, JSON.stringify(record));
    } catch {
      // Ignore storage quota failures
    }
  }

  private clearUpgradeIntentFor(tabId: string): void {
    try {
      const raw = localStorage.getItem(this.upgradeIntentKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<UpgradeIntentRecord>;
      if (parsed?.tabId === tabId) {
        localStorage.removeItem(this.upgradeIntentKey);
      }
    } catch {
      // Ignore storage failures
    }
  }

  private clearOwnUpgradeIntent(): void {
    this.clearUpgradeIntentFor(this.tabId);
  }

  private noteUpgradeChallenger(
    tabId: string,
    buildAt: number,
    durationMs = UPGRADE_YIELD_WINDOW_MS,
    replace = false,
  ): void {
    if (!this.isChallengerNewer(buildAt)) return;
    const expiresAt = this.nowFn() + durationMs;
    const prev = this.upgradeChallengers.get(tabId);
    this.upgradeChallengers.set(tabId, {
      buildAt: prev ? Math.max(prev.buildAt, buildAt) : buildAt,
      expiresAt: !replace && prev ? Math.max(prev.expiresAt, expiresAt) : expiresAt,
    });
  }

  private shouldDeferLockForUpgrade(): boolean {
    if (this.topUpgradeChallenger()) return true;
    const intent = this.readUpgradeIntent();
    if (
      intent &&
      intent.tabId !== this.tabId &&
      this.isChallengerNewer(intent.buildAt, intent.runtimeVersion)
    ) {
      this.upgradeChallengers.set(intent.tabId, {
        buildAt: intent.buildAt,
        expiresAt: intent.expiresAt,
      });
      return true;
    }
    return false;
  }

  private maxUpgradeDeferralUntil(): number {
    this.pruneExpiredUpgradeChallengers();
    let maxUntil = 0;
    for (const entry of this.upgradeChallengers.values()) {
      if (this.isChallengerNewer(entry.buildAt) && entry.expiresAt > maxUntil) {
        maxUntil = entry.expiresAt;
      }
    }
    return maxUntil;
  }

  private scheduleUpgradeRequeue(waitUntilWindowExpires = false): void {
    this.clearUpgradeRequeueTimer();
    if (!this.active || this.released || !this.usingWebLocks) return;
    const maxUntil = this.maxUpgradeDeferralUntil();
    const remainingMs = waitUntilWindowExpires
      ? Math.max(UPGRADE_REQUEUE_DELAY_MS, maxUntil - this.nowFn() + 10)
      : UPGRADE_REQUEUE_DELAY_MS;
    this.upgradeRequeueTimer = setTimeout(() => {
      this.upgradeRequeueTimer = null;
      if (!this.active || this.released || !this.usingWebLocks) return;
      if (this.state === 'leader' || this.lockAbortController || this.lockReleaseResolve) return;
      if (this.isActiveLegacyLease(this.readLease())) return;
      void this.startWebLockElection();
    }, remainingMs);
  }

  private extendUpgradeIntentForChallenger(
    challengerTabId: string,
    challengerBuildAt: number,
    durationMs: number,
    replace = false,
  ): void {
    try {
      const existing = this.readUpgradeIntent();
      const now = this.nowFn();
      const expiresAt = now + durationMs;
      if (existing && existing.tabId === challengerTabId) {
        if (replace || expiresAt > existing.expiresAt) {
          localStorage.setItem(
            this.upgradeIntentKey,
            JSON.stringify({ ...existing, expiresAt }),
          );
        }
        return;
      }
      if (existing && existing.buildAt > challengerBuildAt) return;
      localStorage.setItem(
        this.upgradeIntentKey,
        JSON.stringify({
          tabId: challengerTabId,
          buildVersion: String(challengerBuildAt),
          buildAt: challengerBuildAt,
          expiresAt,
        }),
      );
    } catch {
      // Ignore storage quota failures
    }
  }

  private yieldForUpgrade(challengerTabId: string, challengerBuildAt: number): void {
    const drainDuration =
      this.state === 'leader' && this.beforeUpgradeYieldFn ? UPGRADE_DRAIN_WAIT_MS : UPGRADE_YIELD_WINDOW_MS;
    this.noteUpgradeChallenger(challengerTabId, challengerBuildAt, drainDuration);
    if (this.state !== 'leader') return;
    this.broadcast({
      type: 'upgrade-ack',
      tabId: this.tabId,
      at: this.nowFn(),
      ...this.buildFields(),
    });
    if (this.beforeUpgradeYieldFn) {
      this.extendUpgradeIntentForChallenger(challengerTabId, challengerBuildAt, UPGRADE_DRAIN_WAIT_MS);
    }
    if (this.pendingUpgradeYield || this.upgradeDrainRetryTimer) return;
    this.startUpgradeDrainAttempt();
  }

  private startUpgradeDrainAttempt(): void {
    if (this.pendingUpgradeYield || !this.active || this.released || this.state !== 'leader') return;
    if (!this.topUpgradeChallenger()) return;
    this.clearUpgradeDrainRetryTimer();
    this.pendingUpgradeYield = true;

    const finishYield = (readyToYield: boolean) => {
      if (!this.pendingUpgradeYield) return;
      this.pendingUpgradeYield = false;
      if (!this.active || this.released || this.state !== 'leader') return;
      const top = this.topUpgradeChallenger();
      if (!top) return;
      if (!readyToYield) {
        // Active work (such as a progressing upload, rename, or pending sign-in) is still running;
        // postpone yielding without extending challenger liveness so a vanished challenger expires
        // naturally unless it sends a fresh renewal `upgrade-request`.
        this.clearUpgradeDrainRetryTimer();
        this.upgradeDrainRetryTimer = setTimeout(() => {
          this.upgradeDrainRetryTimer = null;
          this.startUpgradeDrainAttempt();
        }, 1_000);
        return;
      }
      // Replace the longer drain deadline with the short handoff window right before releasing
      // so ownership transfers cleanly while a vanished challenger stalls leadership for at most 3s.
      for (const [id, entry] of this.upgradeChallengers.entries()) {
        if (this.isChallengerNewer(entry.buildAt)) {
          this.noteUpgradeChallenger(id, entry.buildAt, UPGRADE_YIELD_WINDOW_MS, true);
        }
      }
      this.extendUpgradeIntentForChallenger(top.tabId, top.buildAt, UPGRADE_YIELD_WINDOW_MS, true);
      if (this.usingWebLocks) {
        this.stopHeartbeat();
        this.releaseWebLock();
        this.setState('standby');
        this.scheduleUpgradeRequeue(false);
        return;
      }
      // Lease fallback: release cleanly so the waiting newer-build tab claims without aborting work.
      this.stopHeartbeat();
      this.clearOwnLease();
      this.setState('standby');
      this.broadcast({ type: 'release', tabId: this.tabId, at: this.nowFn() });
      this.startHeartbeat();
    };

    if (!this.beforeUpgradeYieldFn) {
      finishYield(true);
      return;
    }

    let drainResult: Promise<boolean | void> | boolean | void;
    try {
      drainResult = this.beforeUpgradeYieldFn();
    } catch {
      finishYield(true);
      return;
    }
    if (drainResult && typeof (drainResult as Promise<boolean | void>).then === 'function') {
      void (drainResult as Promise<boolean | void>).then(
        (ok) => finishYield(ok !== false),
        () => finishYield(true),
      );
    } else {
      finishYield(drainResult !== false);
    }
  }

  private scheduleUpgradeRetry(targetKey: string, opts?: { delayMs?: number; isRenewal?: boolean }): void {
    this.clearUpgradeRetryTimer();
    if (!this.active || this.released || this.state === 'leader') return;
    const isRenewal = opts?.isRenewal === true;
    if (!isRenewal) {
      const maxRetries = this.upgradeAckReceived ? MAX_ACKED_UPGRADE_RETRIES : MAX_UNACKED_UPGRADE_RETRIES;
      if (this.upgradeRequestRetries >= maxRetries) return;
    }
    const delayMs =
      opts?.delayMs ?? (this.upgradeAckReceived ? UPGRADE_DRAIN_WAIT_MS : UPGRADE_RETRY_UNACKED_DELAY_MS);
    this.upgradeRetryTimer = setTimeout(() => {
      this.upgradeRetryTimer = null;
      if (!this.active || this.released || this.state === 'leader') return;
      if (this.lastUpgradeRequestTarget !== targetKey) return;
      const lease = this.readLease();
      const targetTabId = targetKey === '__unknown__' ? null : targetKey;
      if (
        targetTabId &&
        lease &&
        lease.tabId !== targetTabId &&
        this.isLeaseFresh(lease) &&
        !this.isStrictlyNewerThan(lease.buildAt ?? null, lease.buildVersion, lease.runtimeVersion)
      ) {
        this.clearUpgradeRequestState();
        return;
      }
      if (!this.isStrictlyNewerThan(this.leaderBuildAt, this.leaderBuildVersion, this.leaderRuntimeVersion)) {
        this.clearUpgradeRequestState();
        return;
      }
      if (!isRenewal) {
        this.upgradeRequestRetries += 1;
      }
      this.requestBuildUpgrade(targetTabId, { force: true });
    }, delayMs);
  }

  private requestBuildUpgrade(targetLeaderTabId: string | null, opts?: { force?: boolean }): void {
    if (this.buildAt === null || !this.buildVersion) return;
    const targetKey = targetLeaderTabId ?? '__unknown__';
    const now = this.nowFn();
    if (!opts?.force && this.lastUpgradeRequestTarget === targetKey) {
      if (now - this.lastUpgradeRequestAt < UPGRADE_DRAIN_WAIT_MS) return;
      this.upgradeRequestRetries = 0;
    } else if (this.lastUpgradeRequestTarget !== targetKey) {
      this.upgradeRequestRetries = 0;
      this.upgradeAckReceived = false;
    }
    this.lastUpgradeRequestTarget = targetKey;
    this.lastUpgradeRequestAt = now;
    this.writeUpgradeIntent(UPGRADE_YIELD_WINDOW_MS);
    this.broadcast({
      type: 'upgrade-request',
      tabId: this.tabId,
      at: now,
      buildVersion: this.buildVersion,
      buildAt: this.buildAt,
      ...(this.runtimeVersion ? { runtimeVersion: this.runtimeVersion } : {}),
      usingWebLocks: this.usingWebLocks,
    });
    this.scheduleUpgradeRetry(targetKey);
  }

  private setState(next: TabLeadershipState): void {
    if (next === 'leader') {
      this.setLeaderTabId(this.tabId);
    } else if (this.leaderTabId === this.tabId) {
      this.setLeaderTabId(null);
    }
    if (this.state === next) return;
    this.state = next;
    for (const listener of [...this.listeners]) {
      try {
        listener(next);
      } catch {
        // isolate listener errors
      }
    }
  }

  private readLease(): TabLeaseRecord | null {
    try {
      const raw = localStorage.getItem(this.storageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<TabLeaseRecord>;
      if (typeof parsed?.tabId === 'string' && typeof parsed?.updatedAt === 'number') {
        const buildVersion =
          typeof parsed.buildVersion === 'string' && parsed.buildVersion.trim()
            ? parsed.buildVersion.trim()
            : undefined;
        const buildAt =
          typeof parsed.buildAt === 'number' && Number.isSafeInteger(parsed.buildAt) && parsed.buildAt > 0
            ? parsed.buildAt
            : (parseNaraBuildTimestamp(buildVersion) ?? undefined);
        const runtimeVersion =
          typeof parsed.runtimeVersion === 'string' && parsed.runtimeVersion.trim()
            ? parsed.runtimeVersion.trim()
            : undefined;
        return {
          tabId: parsed.tabId,
          updatedAt: parsed.updatedAt,
          ...(parsed.webLock === true ? { webLock: true } : {}),
          ...(parsed.hub === true ? { hub: true } : {}),
          ...(buildVersion ? { buildVersion } : {}),
          ...(buildAt !== undefined ? { buildAt } : {}),
          ...(runtimeVersion ? { runtimeVersion } : {}),
        };
      }
    } catch {
      // Ignore storage access failures
    }
    return null;
  }

  private writeLease(): void {
    try {
      const record: TabLeaseRecord = {
        tabId: this.tabId,
        updatedAt: this.nowFn(),
        hub: true,
        ...(this.usingWebLocks ? { webLock: true } : {}),
        ...this.buildFields(),
      };
      localStorage.setItem(this.storageKey, JSON.stringify(record));
    } catch {
      // Ignore storage quota failures
    }
  }

  private isActiveLegacyLease(lease: TabLeaseRecord | null): boolean {
    return Boolean(
      lease && lease.tabId !== this.tabId && !lease.hub && !lease.webLock && this.isLeaseFresh(lease),
    );
  }

  private isLiveWebLockLease(lease: TabLeaseRecord | null): boolean {
    return Boolean(
      lease && lease.tabId !== this.tabId && lease.webLock === true && this.isLeaseFresh(lease),
    );
  }

  private clearOwnLease(): void {
    try {
      const current = this.readLease();
      if (current?.tabId === this.tabId) {
        localStorage.removeItem(this.storageKey);
      }
    } catch {
      // Ignore storage failures
    }
  }

  private isLeaseFresh(lease: TabLeaseRecord | null): boolean {
    if (!lease) return false;
    return this.nowFn() - lease.updatedAt < this.leaseTtlMs;
  }

  private broadcast(msg: LeaderMessage): void {
    try {
      this.channel?.postMessage(msg);
    } catch {
      // Ignore closed channel errors
    }
  }

  private handleMessage(msg: LeaderMessage): void {
    if (!this.active || this.released || !msg || msg.tabId === this.tabId) return;
    if (msg.type === 'upgrade-request') {
      const challengerBuildAt =
        typeof msg.buildAt === 'number' && Number.isSafeInteger(msg.buildAt) && msg.buildAt > 0
          ? msg.buildAt
          : parseNaraBuildTimestamp(msg.buildVersion);
      // Only cooperate when the challenger uses the same election mode (e.g. a Web Lock leader
      // only yields to a challenger that actually queued for the Web Lock, never to a lease-mode
      // tab that cannot acquire the lock).
      const modeMatches = this.usingWebLocks ? msg.usingWebLocks === true : msg.usingWebLocks !== true;
      if (modeMatches && this.isChallengerNewer(challengerBuildAt, msg.runtimeVersion)) {
        this.yieldForUpgrade(msg.tabId, challengerBuildAt);
      }
      return;
    }
    if (msg.type === 'upgrade-ack') {
      if (this.state !== 'leader') {
        // Leader is cooperatively draining active operations before yielding; extend our upgrade
        // intent window so queued older tabs stay deferred until the lock or lease hands over,
        // and schedule a liveness renewal halfway through the drain window.
        if (this.lastUpgradeRequestTarget !== null) {
          this.upgradeAckReceived = true;
          this.upgradeRequestRetries = 0;
          this.lastUpgradeRequestAt = this.nowFn();
          this.writeUpgradeIntent(UPGRADE_DRAIN_WAIT_MS);
          this.scheduleUpgradeRetry(this.lastUpgradeRequestTarget, {
            delayMs: UPGRADE_CHALLENGER_RENEW_MS,
            isRenewal: true,
          });
        }
      }
      return;
    }
    if (msg.type === 'who-is-leader') {
      // Discovery only: never tear down a healthy connection on `who-is-leader`.
      if (this.state === 'leader') {
        this.broadcast({
          type: 'leader-announce',
          tabId: this.tabId,
          at: this.nowFn(),
          ...this.buildFields(),
        });
      }
      return;
    }
    if (msg.type === 'leader-announce') {
      if (this.state !== 'leader') {
        const lease = this.readLease();
        if (!this.usingWebLocks) {
          // Validate against the current fresh lease so delayed announcements from superseded tabs
          // can never trigger a downgrade or override a live Web Lock holder.
          if (!lease || lease.tabId !== msg.tabId || !this.isLeaseFresh(lease)) {
            return;
          }
          this.setLeaderTabId(msg.tabId);
          this.noteLeaderBuild(
            msg.tabId,
            msg.buildVersion ?? lease.buildVersion,
            msg.buildAt ?? lease.buildAt,
            msg.runtimeVersion ?? lease.runtimeVersion,
          );
          if (
            !this.isLiveWebLockLease(lease) &&
            !this.isActiveLegacyLease(lease) &&
            this.isStrictlyNewerThan(
              lease.buildAt ?? msg.buildAt ?? null,
              lease.buildVersion ?? msg.buildVersion,
              msg.runtimeVersion ?? lease.runtimeVersion,
            )
          ) {
            this.requestBuildUpgrade(msg.tabId);
          }
          return;
        }
        this.setLeaderTabId(msg.tabId);
        this.noteLeaderBuild(msg.tabId, msg.buildVersion, msg.buildAt, msg.runtimeVersion);
        const announcedBuildAt =
          typeof msg.buildAt === 'number' && Number.isSafeInteger(msg.buildAt) && msg.buildAt > 0
            ? msg.buildAt
            : parseNaraBuildTimestamp(msg.buildVersion);
        if (
          this.isStrictlyNewerThan(announcedBuildAt, msg.buildVersion, msg.runtimeVersion) &&
          !this.isActiveLegacyLease(lease)
        ) {
          if (!this.lockAbortController && !this.lockReleaseResolve && !this.upgradeRequeueTimer) {
            void this.startWebLockElection();
          }
          this.requestBuildUpgrade(msg.tabId);
        }
      }
      return;
    }
    if (msg.type === 'claim') {
      if (this.usingWebLocks) {
        const lease = this.readLease();
        if (lease && this.isActiveLegacyLease(lease) && lease.tabId === msg.tabId) {
          this.yieldToLegacyLeader(lease.tabId);
        } else if (this.state !== 'leader') {
          this.setLeaderTabId(msg.tabId);
          this.noteLeaderBuild(
            msg.tabId,
            msg.buildVersion ?? lease?.buildVersion,
            msg.buildAt ?? lease?.buildAt,
            msg.runtimeVersion ?? lease?.runtimeVersion,
          );
        }
        return;
      }
      // Only yield if the sender currently holds the active lease in storage.
      // When two tabs claim concurrently, this prevents a stale in-flight
      // `claim` from forcing the winning lease holder into standby too.
      const lease = this.readLease();
      if (lease && lease.tabId === msg.tabId && this.isLeaseFresh(lease)) {
        this.setLeaderTabId(msg.tabId);
        this.noteLeaderBuild(
          msg.tabId,
          msg.buildVersion ?? lease.buildVersion,
          msg.buildAt ?? lease.buildAt,
          msg.runtimeVersion ?? lease.runtimeVersion,
        );
        this.yieldToOtherTab();
      }
    } else if (msg.type === 'release') {
      if (this.leaderTabId === msg.tabId) {
        this.setLeaderTabId(null);
      }
      this.upgradeChallengers.delete(msg.tabId);
      this.clearUpgradeIntentFor(msg.tabId);
      const remainingChallenger = this.topUpgradeChallenger();
      if (remainingChallenger) {
        // Preserve upgrade intent for any surviving newer-build challenger when another one closes.
        this.extendUpgradeIntentForChallenger(
          remainingChallenger.tabId,
          remainingChallenger.buildAt,
          Math.max(UPGRADE_YIELD_WINDOW_MS, remainingChallenger.expiresAt - this.nowFn()),
        );
      } else {
        this.clearDeferredUpgrade();
        this.clearUpgradeRequeueTimer();
        this.clearUpgradeDrainRetryTimer();
      }
      if (this.usingWebLocks) {
        // If we were deferring to a legacy v1 tab or an upgrade challenger that just released cleanly,
        // acquire Web Lock now.
        if (
          this.state === 'standby' &&
          !remainingChallenger &&
          !this.lockAbortController &&
          !this.lockReleaseResolve
        ) {
          const lease = this.readLease();
          if (!this.isActiveLegacyLease(lease) || lease?.tabId === msg.tabId) {
            void this.startWebLockElection();
          }
        }
        return;
      }
      // Another tab closed or yielded cleanly — take over if we are not deferring to a newer build.
      if (this.state === 'standby' && !this.shouldDeferLockForUpgrade()) {
        const canClaim = this.isVisibleFn() || this.lastUpgradeRequestTarget === msg.tabId;
        const lease = this.readLease();
        if (canClaim && (!this.isLeaseFresh(lease) || lease?.tabId === msg.tabId)) {
          this.claim();
        }
      }
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private checkLeaseAndTakeOver(allowHidden = false): void {
    if (this.usingWebLocks) return;
    if (!this.active || this.released || this.state !== 'standby') return;
    if (!allowHidden && !this.isVisibleFn()) return;
    const current = this.readLease();
    if (!this.isLeaseFresh(current)) {
      if (!this.shouldDeferLockForUpgrade()) {
        this.claim();
      }
    } else if (current && current.tabId !== this.tabId) {
      this.setLeaderTabId(current.tabId);
      this.noteLeaderBuild(current.tabId, current.buildVersion, current.buildAt, current.runtimeVersion);
      if (
        !this.isLiveWebLockLease(current) &&
        !this.isActiveLegacyLease(current) &&
        this.isStrictlyNewerThan(current.buildAt ?? null, current.buildVersion, current.runtimeVersion)
      ) {
        this.requestBuildUpgrade(current.tabId);
      }
    }
  }

  private yieldToOtherTab(): void {
    this.setState('standby');
    // Keep lease-expiry monitoring active while in standby so a crashed leader
    // (which never broadcasts `release`) is automatically replaced once its lease expires.
    if (!this.usingWebLocks && this.active && !this.released && !this.heartbeatTimer) {
      this.startHeartbeat();
    }
  }

  private startHeartbeat(): void {
    if (this.usingWebLocks) return;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (!this.active || this.released) return;
      if (this.state === 'leader') {
        const current = this.readLease();
        if (current && current.tabId !== this.tabId && this.isLeaseFresh(current)) {
          this.setLeaderTabId(current.tabId);
          this.noteLeaderBuild(current.tabId, current.buildVersion, current.buildAt);
          this.yieldToOtherTab();
          return;
        }
        this.writeLease();
      } else {
        // Allow hidden tabs to take over on heartbeat if no visible tab claimed an expired lease.
        this.checkLeaseAndTakeOver(true);
      }
    }, this.heartbeatMs);
  }

  private releaseWebLock(): void {
    this.lockGeneration += 1;
    if (this.lockAbortController) {
      try {
        this.lockAbortController.abort();
      } catch {
        // ignore abort errors
      }
      this.lockAbortController = null;
    }
    if (this.lockReleaseResolve) {
      const resolve = this.lockReleaseResolve;
      this.lockReleaseResolve = null;
      resolve();
    }
  }

  private yieldToLegacyLeader(legacyTabId: string): void {
    this.clearUpgradeRequeueTimer();
    this.clearUpgradeDrainRetryTimer();
    this.clearDeferredUpgrade();
    this.releaseWebLock();
    this.setLeaderTabId(legacyTabId);
    this.setState('standby');
    this.startWebLockLegacyWatch();
  }

  private startWebLockLeaseHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.active || this.released || !this.usingWebLocks) return;
      if (this.state !== 'leader') return;
      const current = this.readLease();
      if (current && this.isActiveLegacyLease(current)) {
        this.yieldToLegacyLeader(current.tabId);
        return;
      }
      this.writeLease();
    }, this.heartbeatMs);
  }

  private startWebLockLegacyWatch(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.active || this.released || !this.usingWebLocks) return;
      if (this.state === 'leader') return;
      const current = this.readLease();
      if (!this.isActiveLegacyLease(current)) {
        this.stopHeartbeat();
        if (!this.lockAbortController && !this.lockReleaseResolve) {
          void this.startWebLockElection();
        }
      }
    }, this.heartbeatMs);
  }

  private startWebLockElection(): Promise<TabLeadershipState> {
    this.clearUpgradeRequeueTimer();
    this.releaseWebLock();
    const gen = this.lockGeneration;
    const locks = (navigator as Navigator & { locks: LockManager }).locks;

    const holdLock = (): Promise<void> =>
      new Promise<void>((resolve) => {
        if (!this.active || this.released || this.lockGeneration !== gen) {
          resolve();
          return;
        }
        this.clearDeferredUpgrade();
        this.clearUpgradeDrainRetryTimer();
        this.clearUpgradeRequestState();
        this.clearOwnUpgradeIntent();
        const hadLegacyLeader = this.isActiveLegacyLease(this.readLease());
        this.lockReleaseResolve = resolve;
        this.writeLease();
        this.startWebLockLeaseHeartbeat();
        this.setState('leader');
        if (hadLegacyLeader) {
          // Pre-update tabs do not implement TabSyncHub; sending `claim` makes the legacy tab
          // cleanly yield into standby so the hub-capable tab serves all new windows without split-brain.
          this.broadcast({
            type: 'claim',
            tabId: this.tabId,
            at: this.nowFn(),
            ...this.buildFields(),
          });
        }
        this.broadcast({
          type: 'leader-announce',
          tabId: this.tabId,
          at: this.nowFn(),
          ...this.buildFields(),
        });
      });

    const queueBlockingWait = () => {
      if (!this.active || this.released || this.lockGeneration !== gen) return;
      const ac = new AbortController();
      this.lockAbortController = ac;
      const req = locks
        .request(this.lockName, { mode: 'exclusive', signal: ac.signal }, async () => {
          if (this.lockAbortController === ac) {
            this.lockAbortController = null;
          }
          if (this.shouldDeferLockForUpgrade()) {
            this.setState('standby');
            this.scheduleUpgradeRequeue(false);
            return;
          }
          await holdLock();
        })
        .catch(() => {
          // Expected AbortError when released/disposed while waiting.
        })
        .finally(() => {
          if (this.activeLockRequestPromise === req) {
            this.activeLockRequestPromise = null;
          }
        });
      this.activeLockRequestPromise = req;
    };

    const ready = new Promise<TabLeadershipState>((resolveReady) => {
      let settled = false;
      const finish = (st: TabLeadershipState) => {
        if (settled) return;
        settled = true;
        resolveReady(st);
      };

      const probeReq = locks
        .request(this.lockName, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
          if (!this.active || this.released || this.lockGeneration !== gen) {
            finish('standby');
            return;
          }
          if (lock) {
            if (this.shouldDeferLockForUpgrade()) {
              this.setState('standby');
              this.scheduleUpgradeRequeue(true);
              finish('standby');
              return;
            }
            const held = holdLock();
            finish('leader');
            await held;
            return;
          }
          // Another tab already holds the exclusive lock: remain standby and wait in queue.
          const existing = this.readLease();
          if (existing && existing.tabId !== this.tabId) {
            this.setLeaderTabId(existing.tabId);
            this.noteLeaderBuild(existing.tabId, existing.buildVersion, existing.buildAt, existing.runtimeVersion);
          }
          this.setState('standby');
          // Queue in Web Locks BEFORE requesting a build upgrade so the incumbent's release
          // hands the exclusive lock directly to this newer-build tab. Write the synchronous
          // upgrade intent first so any older queued tab defers even before BroadcastChannel delivers.
          const shouldRequestUpgrade = Boolean(
            existing &&
              existing.tabId !== this.tabId &&
              !this.isActiveLegacyLease(existing) &&
              this.isStrictlyNewerThan(existing.buildAt ?? null, existing.buildVersion, existing.runtimeVersion),
          );
          if (shouldRequestUpgrade) {
            this.writeUpgradeIntent(UPGRADE_YIELD_WINDOW_MS);
          }
          queueBlockingWait();
          this.broadcast({
            type: 'who-is-leader',
            tabId: this.tabId,
            at: this.nowFn(),
            ...this.buildFields(),
          });
          if (shouldRequestUpgrade && existing) {
            this.requestBuildUpgrade(existing.tabId);
          }
          finish('standby');
        })
        .catch(() => {
          // If Web Locks fails unexpectedly at runtime, fall back to lease mode.
          if (!this.active || this.released || this.lockGeneration !== gen) {
            finish('standby');
            return;
          }
          this.usingWebLocks = false;
          const fallbackState = this.startLeaseElection();
          finish(fallbackState);
        })
        .finally(() => {
          if (this.activeLockRequestPromise === probeReq) {
            this.activeLockRequestPromise = null;
          }
        });
      this.activeLockRequestPromise = probeReq;
    });

    this.electionReadyPromise = ready;
    return ready;
  }

  private startLeaseElection(): TabLeadershipState {
    if (this.state === 'leader' && this.heartbeatTimer) {
      this.electionReadyPromise = Promise.resolve(this.state);
      return this.state;
    }

    const existing = this.readLease();
    const otherActive = Boolean(existing && existing.tabId !== this.tabId && this.isLeaseFresh(existing));
    const otherIsLegacy = this.isActiveLegacyLease(existing);
    const otherHoldsWebLock = this.isLiveWebLockLease(existing);

    // Take over immediately only when no live leader exists (and no newer-build handoff is
    // in progress) or the lease is a pre-hub legacy tab. For healthy hub-capable older builds
    // in lease mode, join standby and request a cooperative upgrade so the incumbent can drain
    // active uploads/sign-ins before handing off.
    const deferringToUpgrade = this.shouldDeferLockForUpgrade();
    if (
      !deferringToUpgrade &&
      (!otherActive ||
        otherIsLegacy ||
        (!otherHoldsWebLock && !this.channel && this.isVisibleFn()))
    ) {
      this.claim();
    } else {
      if (otherActive && existing) {
        this.setLeaderTabId(existing.tabId);
        this.noteLeaderBuild(existing.tabId, existing.buildVersion, existing.buildAt, existing.runtimeVersion);
      }
      this.setState('standby');
      this.broadcast({
        type: 'who-is-leader',
        tabId: this.tabId,
        at: this.nowFn(),
        ...this.buildFields(),
      });
      if (
        otherActive &&
        existing &&
        !otherHoldsWebLock &&
        !otherIsLegacy &&
        this.isStrictlyNewerThan(existing.buildAt ?? null, existing.buildVersion, existing.runtimeVersion)
      ) {
        this.requestBuildUpgrade(existing.tabId);
      }
      this.startHeartbeat();
    }

    this.electionReadyPromise = Promise.resolve(this.state);
    return this.state;
  }

  /**
   * Starts listening for sibling tabs with sticky leadership:
   * - If no live leader exists, this tab becomes `leader`.
   * - If a live leader already exists, this tab stays `standby` (follower) without disrupting it.
   * Safe to call again after `release()` (e.g. BFCache restore or re-init).
   */
  start(): TabLeadershipState {
    this.released = false;
    if (!this.active) {
      this.active = true;
      this.usingWebLocks = canUseWebLocks(this.useWebLocksOption);

      if (typeof BroadcastChannel !== 'undefined') {
        try {
          this.channel = new BroadcastChannel(this.channelName);
          this.channel.onmessage = (ev) => {
            this.handleMessage(ev.data as LeaderMessage);
          };
        } catch {
          this.channel = null;
        }
      }

      if (typeof window !== 'undefined') {
        this.boundStorageHandler = (e: StorageEvent) => {
          if (e.key !== this.storageKey || !this.active || this.released) return;
          const lease = this.readLease();
          if (this.usingWebLocks) {
            if (lease && this.isActiveLegacyLease(lease)) {
              if (this.state === 'leader') {
                this.yieldToLegacyLeader(lease.tabId);
              } else {
                this.setLeaderTabId(lease.tabId);
              }
            } else if (this.state !== 'leader') {
              this.setLeaderTabId(lease && lease.tabId !== this.tabId ? lease.tabId : null);
              if (lease && lease.tabId !== this.tabId) {
                this.noteLeaderBuild(lease.tabId, lease.buildVersion, lease.buildAt, lease.runtimeVersion);
              }
              if (!lease && !this.lockAbortController && !this.lockReleaseResolve && !this.upgradeRequeueTimer) {
                this.stopHeartbeat();
                void this.startWebLockElection();
              }
            }
            return;
          }
          if (lease && lease.tabId !== this.tabId && this.isLeaseFresh(lease)) {
            this.setLeaderTabId(lease.tabId);
            this.noteLeaderBuild(lease.tabId, lease.buildVersion, lease.buildAt, lease.runtimeVersion);
            this.yieldToOtherTab();
          } else if (!lease && this.state === 'standby') {
            this.checkLeaseAndTakeOver(this.lastUpgradeRequestTarget !== null);
          }
        };
        this.boundUnloadHandler = () => {
          this.release();
        };
        this.boundPageShowHandler = (e: PageTransitionEvent) => {
          // Restoring from browser BFCache does not re-run app bootstrap; re-elect leadership
          // if `pagehide` released ownership while this instance stayed active.
          if (e.persisted && this.active && this.released) {
            this.start();
          }
        };
        window.addEventListener('storage', this.boundStorageHandler);
        window.addEventListener('pagehide', this.boundUnloadHandler);
        window.addEventListener('beforeunload', this.boundUnloadHandler);
        window.addEventListener('pageshow', this.boundPageShowHandler);
      }

      if (typeof document !== 'undefined') {
        this.boundVisibilityHandler = () => {
          if (
            this.usingWebLocks &&
            this.active &&
            !this.released &&
            this.state === 'standby' &&
            this.isVisibleFn()
          ) {
            const lease = this.readLease();
            if (this.isActiveLegacyLease(lease)) {
              this.stopHeartbeat();
              void this.startWebLockElection();
              return;
            }
            const targetLeader = this.leaderTabId ?? (lease && lease.tabId !== this.tabId ? lease.tabId : null);
            if (
              targetLeader &&
              this.isStrictlyNewerThan(
                this.leaderBuildAt ?? lease?.buildAt ?? null,
                this.leaderBuildVersion ?? lease?.buildVersion,
                this.leaderRuntimeVersion ?? lease?.runtimeVersion,
              )
            ) {
              this.requestBuildUpgrade(targetLeader);
            }
            return;
          }
          if (
            !this.usingWebLocks &&
            this.active &&
            !this.released &&
            this.state === 'standby' &&
            this.isVisibleFn() &&
            this.isActiveLegacyLease(this.readLease())
          ) {
            this.claim();
            return;
          }
          this.checkLeaseAndTakeOver(false);
        };
        document.addEventListener('visibilitychange', this.boundVisibilityHandler);
      }
    }

    if (this.usingWebLocks) {
      if (this.state === 'leader' && this.lockReleaseResolve) {
        this.electionReadyPromise = Promise.resolve('leader');
        return 'leader';
      }
      if (!this.lockAbortController && !this.lockReleaseResolve) {
        void this.startWebLockElection();
      }
      return this.state;
    }

    return this.startLeaseElection();
  }

  /**
   * Explicitly claims leadership for this tab (used in lease fallback or manual tests).
   * Under Web Locks, ownership is strictly lock-ordered; calling `claim()` while standby
   * simply ensures election is running.
   */
  claim(): void {
    if (!this.active) return;
    this.released = false;
    if (this.usingWebLocks) {
      if (this.state !== 'leader' && !this.lockAbortController && !this.lockReleaseResolve) {
        void this.startWebLockElection();
      }
      return;
    }
    this.clearDeferredUpgrade();
    this.clearUpgradeDrainRetryTimer();
    this.clearUpgradeRequestState();
    this.clearOwnUpgradeIntent();
    this.writeLease();
    this.broadcast({ type: 'claim', tabId: this.tabId, at: this.nowFn(), ...this.buildFields() });
    this.broadcast({
      type: 'leader-announce',
      tabId: this.tabId,
      at: this.nowFn(),
      ...this.buildFields(),
    });
    this.setState('leader');
    this.startHeartbeat();
  }

  /**
   * Releases leadership when this tab closes or logs out.
   */
  release(): void {
    this.released = true;
    this.stopHeartbeat();
    this.clearUpgradeRequeueTimer();
    this.clearUpgradeDrainRetryTimer();
    this.clearDeferredUpgrade();
    this.clearOwnUpgradeIntent();
    this.releaseWebLock();
    const wasLeader = this.state === 'leader';
    const hadUpgradeChallenge = this.lastUpgradeRequestTarget !== null;
    this.clearUpgradeRequestState();
    this.clearOwnLease();
    if (wasLeader || hadUpgradeChallenge) {
      this.broadcast({ type: 'release', tabId: this.tabId, at: this.nowFn() });
    }
    this.setState('standby');
  }

  dispose(): void {
    if (!this.active) return;
    this.release();
    this.active = false;
    this.electionReadyPromise = null;
    try {
      this.channel?.close();
    } catch {
      // Ignore close failures
    }
    this.channel = null;
    if (typeof window !== 'undefined') {
      if (this.boundStorageHandler) window.removeEventListener('storage', this.boundStorageHandler);
      if (this.boundUnloadHandler) {
        window.removeEventListener('pagehide', this.boundUnloadHandler);
        window.removeEventListener('beforeunload', this.boundUnloadHandler);
      }
      if (this.boundPageShowHandler) {
        window.removeEventListener('pageshow', this.boundPageShowHandler);
      }
    }
    if (typeof document !== 'undefined' && this.boundVisibilityHandler) {
      document.removeEventListener('visibilitychange', this.boundVisibilityHandler);
    }
    this.boundStorageHandler = null;
    this.boundVisibilityHandler = null;
    this.boundPageShowHandler = null;
    this.boundUnloadHandler = null;
  }
}
