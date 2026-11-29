/**
 * Cross-tab single-owner connection coordinator for Nara.
 *
 * All same-origin browser tabs share one `localStorage` deviceId and Agent-Net identity.
 * Without coordination, two open tabs perpetually evict each other with `4409 replaced`.
 *
 * Uses `BroadcastChannel` + `localStorage` lease heartbeats (so it works over both
 * HTTPS and non-secure HTTP LAN/Tailscale dev origins where `navigator.locks` is unavailable):
 * - A newly opened visible tab cleanly claims ownership and asks background tabs to yield.
 * - Background tabs stop their WebSockets (`standby`) instead of fighting on `4409`.
 * - Closing the active tab releases the lease so any visible standby tab can take over.
 */
import { randomUuid } from './browserCrypto';

export type TabLeadershipState = 'leader' | 'standby';

export interface TabLeaseRecord {
  tabId: string;
  updatedAt: number;
}

type LeaderMessage =
  | { type: 'claim'; tabId: string; at: number }
  | { type: 'release'; tabId: string; at: number };

const DEFAULT_CHANNEL_NAME = 'nara_tab_leader_v1';
const DEFAULT_STORAGE_KEY = 'nara_tab_leader_lease_v1';
const DEFAULT_LEASE_TTL_MS = 8_000;
const DEFAULT_HEARTBEAT_MS = 2_500;

export interface TabLeaderOptions {
  tabId?: string;
  channelName?: string;
  storageKey?: string;
  leaseTtlMs?: number;
  heartbeatMs?: number;
  now?: () => number;
  isVisible?: () => boolean;
}

export class TabConnectionLeader {
  readonly tabId: string;
  private readonly channelName: string;
  private readonly storageKey: string;
  private readonly leaseTtlMs: number;
  private readonly heartbeatMs: number;
  private readonly nowFn: () => number;
  private readonly isVisibleFn: () => boolean;

  private state: TabLeadershipState = 'standby';
  private active = false;
  private channel: BroadcastChannel | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private listeners = new Set<(state: TabLeadershipState) => void>();
  private boundStorageHandler: ((e: StorageEvent) => void) | null = null;
  private boundUnloadHandler: (() => void) | null = null;

  constructor(opts: TabLeaderOptions = {}) {
    this.tabId = opts.tabId ?? randomUuid();
    this.channelName = opts.channelName ?? DEFAULT_CHANNEL_NAME;
    this.storageKey = opts.storageKey ?? DEFAULT_STORAGE_KEY;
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

  onChange(listener: (state: TabLeadershipState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setState(next: TabLeadershipState): void {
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
        return { tabId: parsed.tabId, updatedAt: parsed.updatedAt };
      }
    } catch {
      // Ignore storage access failures
    }
    return null;
  }

  private writeLease(): void {
    try {
      const record: TabLeaseRecord = { tabId: this.tabId, updatedAt: this.nowFn() };
      localStorage.setItem(this.storageKey, JSON.stringify(record));
    } catch {
      // Ignore storage quota failures
    }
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
    if (!this.active || !msg || msg.tabId === this.tabId) return;
    if (msg.type === 'claim') {
      this.yieldToOtherTab();
    } else if (msg.type === 'release') {
      // Another tab closed cleanly — take over if we are visible and no other fresh lease exists
      if (this.state === 'standby' && this.isVisibleFn()) {
        const lease = this.readLease();
        if (!this.isLeaseFresh(lease) || lease?.tabId === msg.tabId) {
          this.claim();
        }
      }
    }
  }

  private yieldToOtherTab(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.setState('standby');
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (!this.active) return;
      if (this.state === 'leader') {
        const current = this.readLease();
        if (current && current.tabId !== this.tabId && this.isLeaseFresh(current)) {
          this.yieldToOtherTab();
          return;
        }
        this.writeLease();
      } else if (this.isVisibleFn()) {
        const current = this.readLease();
        if (!this.isLeaseFresh(current)) {
          this.claim();
        }
      }
    }, this.heartbeatMs);
  }

  /**
   * Starts listening for sibling tabs. If visible (or no live leader exists), claims leadership.
   */
  start(): TabLeadershipState {
    if (this.active) return this.state;
    this.active = true;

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
        if (e.key !== this.storageKey || !this.active) return;
        const lease = this.readLease();
        if (lease && lease.tabId !== this.tabId && this.isLeaseFresh(lease)) {
          this.yieldToOtherTab();
        } else if (!lease && this.state === 'standby' && this.isVisibleFn()) {
          this.claim();
        }
      };
      this.boundUnloadHandler = () => {
        this.release();
      };
      window.addEventListener('storage', this.boundStorageHandler);
      window.addEventListener('pagehide', this.boundUnloadHandler);
      window.addEventListener('beforeunload', this.boundUnloadHandler);
    }

    const existing = this.readLease();
    const otherActive = Boolean(existing && existing.tabId !== this.tabId && this.isLeaseFresh(existing));

    if (this.isVisibleFn() || !otherActive) {
      this.claim();
    } else {
      this.setState('standby');
      this.startHeartbeat();
    }

    return this.state;
  }

  /**
   * Claims leadership for this tab, signaling any previous leader tab to yield cleanly.
   */
  claim(): void {
    if (!this.active) return;
    this.writeLease();
    this.broadcast({ type: 'claim', tabId: this.tabId, at: this.nowFn() });
    this.setState('leader');
    this.startHeartbeat();
  }

  /**
   * Releases leadership when this tab closes or logs out.
   */
  release(): void {
    const wasLeader = this.state === 'leader';
    this.clearOwnLease();
    if (wasLeader) {
      this.broadcast({ type: 'release', tabId: this.tabId, at: this.nowFn() });
    }
    this.yieldToOtherTab();
  }

  dispose(): void {
    if (!this.active) return;
    this.release();
    this.active = false;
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
    }
    this.boundStorageHandler = null;
    this.boundUnloadHandler = null;
  }
}
