import {
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  type RemoteActionInvokeRequest,
} from '@cindy/device-link';
import { api } from './api';
import { TEAMMATES_COLLECTION_ID } from './net/buddySettings';
import {
  isExplicitUnsupportedChannelError,
  isUnsupportedChannelError,
} from './net/channelErrors';
import type { BuddyReadMark } from './types';

export const BUDDY_READ_MIN_INTERVAL_MS = 2_000;
export const BUDDY_READ_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 45_000];

type BuddyKey = Pick<BuddyReadMark, 'executorId' | 'botId'>;

interface ReadReport {
  deviceId: string;
  botId: string;
  seen: number;
  acked: number;
  sending: boolean;
  refused: boolean;
  failures: number;
  notBefore: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const keyOf = (deviceId: string, botId: string): string => `${deviceId}\n${botId}`;

function readConfirmedPosition(response: unknown): number | null {
  const at = (response as { lastReadAt?: unknown } | null | undefined)?.lastReadAt;
  return typeof at === 'number' && Number.isFinite(at) ? at : null;
}

export class BuddyReadReports {
  private scope = '';
  private reports = new Map<string, ReadReport>();
  private known = new Set<string>();
  private online: ReadonlySet<string> = new Set();

  constructor(
    private readonly send: (deviceId: string, botId: string, at: number) => Promise<unknown>,
  ) {}

  setScope(scope: string): void {
    if (scope === this.scope) return;
    this.scope = scope;
    for (const report of this.reports.values()) this.clearTimer(report);
    this.reports = new Map();
    this.known = new Set();
    this.online = new Set();
  }

  sync(marks: readonly BuddyReadMark[], onlineDeviceIds: ReadonlySet<string>): void {
    const wasOnline = this.online;
    this.online = new Set(onlineDeviceIds);
    this.known = new Set(marks.map((mark) => keyOf(mark.executorId, mark.botId)));
    for (const mark of marks) {
      const report = this.reports.get(keyOf(mark.executorId, mark.botId));
      if (report) report.acked = Math.max(report.acked, mark.lastReadAt);
    }
    for (const report of this.reports.values()) {
      if (this.online.has(report.deviceId) && !wasOnline.has(report.deviceId)) {
        report.refused = false;
        report.failures = 0;
        report.notBefore = 0;
      }
      this.flush(report);
    }
  }

  position(buddy: BuddyKey): number {
    const report = this.reports.get(keyOf(buddy.executorId, buddy.botId));
    return report ? Math.max(report.seen, report.acked) : 0;
  }

  report(mark: BuddyReadMark, at: number): void {
    if (!Number.isFinite(at) || at <= 0) return;
    const key = keyOf(mark.executorId, mark.botId);
    let report = this.reports.get(key);
    if (!report) {
      if (mark.lastReadAt >= at) return;
      report = {
        deviceId: mark.executorId,
        botId: mark.botId,
        seen: 0,
        acked: mark.lastReadAt,
        sending: false,
        refused: false,
        failures: 0,
        notBefore: 0,
        timer: null,
      };
      this.reports.set(key, report);
    }
    if (at > report.seen) {
      report.seen = at;
      if (report.failures > 0) {
        report.failures = 0;
        report.notBefore = 0;
      }
    }
    this.flush(report);
  }

  private clearTimer(report: ReadReport): void {
    if (report.timer !== null) clearTimeout(report.timer);
    report.timer = null;
  }

  private flush(report: ReadReport): void {
    this.clearTimer(report);
    if (
      report.seen <= report.acked ||
      report.sending ||
      report.refused ||
      !this.online.has(report.deviceId) ||
      !this.known.has(keyOf(report.deviceId, report.botId))
    ) {
      return;
    }
    const wait = report.notBefore - Date.now();
    if (wait > 0) {
      if (Number.isFinite(wait)) {
        report.timer = setTimeout(() => {
          report.timer = null;
          this.flush(report);
        }, wait);
      }
      return;
    }
    void this.deliver(report, report.seen);
  }

  private async deliver(report: ReadReport, at: number): Promise<void> {
    report.sending = true;
    report.notBefore = Date.now() + BUDDY_READ_MIN_INTERVAL_MS;
    let confirmed = 0;
    try {
      const response = await this.send(report.deviceId, report.botId, at);
      confirmed = readConfirmedPosition(response) ?? at;
    } catch (error) {
      report.refused =
        isUnsupportedChannelError(error) || isExplicitUnsupportedChannelError(error);
    }
    report.acked = Math.max(report.acked, confirmed);
    if (report.acked >= at) {
      report.failures = 0;
    } else if (report.seen === at) {
      const delay = BUDDY_READ_RETRY_DELAYS_MS[report.failures];
      report.failures += 1;
      report.notBefore = delay === undefined ? Number.POSITIVE_INFINITY : Date.now() + delay;
    }
    report.sending = false;
    if (this.reports.get(keyOf(report.deviceId, report.botId)) === report) this.flush(report);
  }
}

export function buildBuddyReadRequest(botId: string, at: number): RemoteActionInvokeRequest {
  return {
    client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [] },
    collectionId: TEAMMATES_COLLECTION_ID,
    actionId: 'read',
    resourceRef: { collectionId: TEAMMATES_COLLECTION_ID, kind: 'bot', id: botId },
    input: { at: Math.floor(at) },
  };
}

export const buddyReadReports = new BuddyReadReports((deviceId, botId, at) =>
  api.remoteResourceInvoke(deviceId, buildBuddyReadRequest(botId, at)),
);
