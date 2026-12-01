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
}

type LeaderMessage =
  | { type: 'claim'; tabId: string; at: number }
  | { type: 'release'; tabId: string; at: number }
  | { type: 'leader-announce'; tabId: string; at: number }
  | { type: 'who-is-leader'; tabId: string; at: number };

const DEFAULT_CHANNEL_NAME = 'nara_tab_leader_v1';
const DEFAULT_STORAGE_KEY = 'nara_tab_leader_lease_v1';
const DEFAULT_LOCK_NAME = 'nara_tab_leader_lock_v1';
const DEFAULT_LEASE_TTL_MS = 8_000;
const DEFAULT_HEARTBEAT_MS = 2_500;

export interface TabLeaderOptions {
  tabId?: string;
  channelName?: string;
  storageKey?: string;
  lockName?: string;
  useWebLocks?: boolean;
  leaseTtlMs?: number;
  heartbeatMs?: number;
  now?: () => number;
  isVisible?: () => boolean;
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
  private readonly channelName: string;
  private readonly storageKey: string;
  private readonly lockName: string;
  private readonly useWebLocksOption: boolean | undefined;
  private readonly leaseTtlMs: number;
  private readonly heartbeatMs: number;
  private readonly nowFn: () => number;
  private readonly isVisibleFn: () => boolean;

  private state: TabLeadershipState = 'standby';
  private leaderTabId: string | null = null;
  private active = false;
  private usingWebLocks = false;
  private channel: BroadcastChannel | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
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
    this.channelName = opts.channelName ?? DEFAULT_CHANNEL_NAME;
    this.storageKey = opts.storageKey ?? DEFAULT_STORAGE_KEY;
    this.lockName = opts.lockName ?? DEFAULT_LOCK_NAME;
    this.useWebLocksOption = opts.useWebLocks;
    this.leaseTtlMs = opts.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.nowFn = opts.now ?? (() => Date.now());
    this.isVisibleFn =
      opts.isVisible ??
      (() => (typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'));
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

  getLeaderTabId(): string | null {
    if (this.state === 'leader') return this.tabId;
    if (this.leaderTabId) return this.leaderTabId;
    const lease = this.readLease();
    if (lease && (this.usingWebLocks || this.isLeaseFresh(lease))) {
      return lease.tabId;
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
    for (const listener of [...this.leaderListeners]) {
      try {
        listener(next);
      } catch {
        // isolate listener errors
      }
    }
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
        return {
          tabId: parsed.tabId,
          updatedAt: parsed.updatedAt,
          ...(parsed.webLock === true ? { webLock: true } : {}),
          ...(parsed.hub === true ? { hub: true } : {}),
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
    if (msg.type === 'who-is-leader') {
      if (this.state === 'leader') {
        this.broadcast({ type: 'leader-announce', tabId: this.tabId, at: this.nowFn() });
      }
      return;
    }
    if (msg.type === 'leader-announce') {
      if (this.state !== 'leader') {
        this.setLeaderTabId(msg.tabId);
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
        }
        return;
      }
      // Only yield if the sender currently holds the active lease in storage.
      // When two tabs claim concurrently, this prevents a stale in-flight
      // `claim` from forcing the winning lease holder into standby too.
      const lease = this.readLease();
      if (lease && lease.tabId === msg.tabId && this.isLeaseFresh(lease)) {
        this.setLeaderTabId(msg.tabId);
        this.yieldToOtherTab();
      }
    } else if (msg.type === 'release') {
      if (this.leaderTabId === msg.tabId) {
        this.setLeaderTabId(null);
      }
      if (this.usingWebLocks) {
        // If we were deferring to a legacy v1 tab that just released cleanly, acquire Web Lock now.
        if (this.state === 'standby' && !this.lockAbortController && !this.lockReleaseResolve) {
          const lease = this.readLease();
          if (!this.isActiveLegacyLease(lease) || lease?.tabId === msg.tabId) {
            void this.startWebLockElection();
          }
        }
        return;
      }
      // Another tab closed cleanly — take over if we are visible and no other fresh lease exists
      if (this.state === 'standby' && this.isVisibleFn()) {
        const lease = this.readLease();
        if (!this.isLeaseFresh(lease) || lease?.tabId === msg.tabId) {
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
      this.claim();
    } else if (current && current.tabId !== this.tabId) {
      this.setLeaderTabId(current.tabId);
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
    this.releaseWebLock();
    const gen = this.lockGeneration;
    const locks = (navigator as Navigator & { locks: LockManager }).locks;

    const holdLock = (): Promise<void> =>
      new Promise<void>((resolve) => {
        if (!this.active || this.released || this.lockGeneration !== gen) {
          resolve();
          return;
        }
        const hadLegacyLeader = this.isActiveLegacyLease(this.readLease());
        this.lockReleaseResolve = resolve;
        this.writeLease();
        this.startWebLockLeaseHeartbeat();
        this.setState('leader');
        if (hadLegacyLeader) {
          // Pre-update tabs do not implement TabSyncHub; sending `claim` makes the legacy tab
          // cleanly yield into standby so the hub-capable tab serves all new windows without split-brain.
          this.broadcast({ type: 'claim', tabId: this.tabId, at: this.nowFn() });
        }
        this.broadcast({ type: 'leader-announce', tabId: this.tabId, at: this.nowFn() });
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
            const held = holdLock();
            finish('leader');
            await held;
            return;
          }
          // Another tab already holds the exclusive lock: remain standby and wait in queue.
          const existing = this.readLease();
          if (existing && existing.tabId !== this.tabId) {
            this.setLeaderTabId(existing.tabId);
          }
          this.setState('standby');
          this.broadcast({ type: 'who-is-leader', tabId: this.tabId, at: this.nowFn() });
          queueBlockingWait();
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

    // Take over from a legacy (pre-hub) lease so new windows never deadlock proxying to an old tab
    // that lacks TabSyncHub. Also claim if BroadcastChannel is unavailable.
    if (!otherActive || otherIsLegacy || (!this.channel && this.isVisibleFn())) {
      this.claim();
    } else {
      this.setLeaderTabId(existing!.tabId);
      this.setState('standby');
      this.broadcast({ type: 'who-is-leader', tabId: this.tabId, at: this.nowFn() });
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
              if (!lease && !this.lockAbortController && !this.lockReleaseResolve) {
                this.stopHeartbeat();
                void this.startWebLockElection();
              }
            }
            return;
          }
          if (lease && lease.tabId !== this.tabId && this.isLeaseFresh(lease)) {
            this.setLeaderTabId(lease.tabId);
            this.yieldToOtherTab();
          } else if (!lease && this.state === 'standby' && this.isVisibleFn()) {
            this.claim();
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
            this.isVisibleFn() &&
            this.isActiveLegacyLease(this.readLease())
          ) {
            this.stopHeartbeat();
            void this.startWebLockElection();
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
    this.writeLease();
    this.broadcast({ type: 'claim', tabId: this.tabId, at: this.nowFn() });
    this.broadcast({ type: 'leader-announce', tabId: this.tabId, at: this.nowFn() });
    this.setState('leader');
    this.startHeartbeat();
  }

  /**
   * Releases leadership when this tab closes or logs out.
   */
  release(): void {
    this.released = true;
    this.stopHeartbeat();
    this.releaseWebLock();
    const wasLeader = this.state === 'leader';
    this.clearOwnLease();
    if (wasLeader) {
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
