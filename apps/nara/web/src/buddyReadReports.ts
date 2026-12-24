import {
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  type RemoteActionInvokeRequest,
} from '@cindy/device-link';
import { api } from './api';
import { classifySyncErrorCode, diagnosticsReporter } from './diagnosticsReporter';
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
  lastSentAt: number;
  connection: number;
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
  private recordedOutages = new Set<string>();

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
    this.recordedOutages = new Set();
  }

  sync(marks: readonly BuddyReadMark[], onlineDeviceIds: ReadonlySet<string>): void {
    const wasOnline = this.online;
    this.online = new Set(onlineDeviceIds);
    this.known = new Set(marks.map((mark) => keyOf(mark.executorId, mark.botId)));
    for (const mark of marks) {
      const report = this.reports.get(keyOf(mark.executorId, mark.botId));
      if (report) report.acked = Math.max(report.acked, mark.lastReadAt);
    }
    for (const deviceId of this.online) {
      if (!wasOnline.has(deviceId)) this.recordedOutages.delete(deviceId);
    }
    for (const report of this.reports.values()) {
      if (this.online.has(report.deviceId) && !wasOnline.has(report.deviceId)) {
        report.refused = false;
        report.failures = 0;
        report.notBefore = 0;
        report.connection += 1;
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
    if (!this.known.has(key)) return;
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
        lastSentAt: Number.NEGATIVE_INFINITY,
        connection: 0,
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
    const wait =
      Math.max(report.notBefore, report.lastSentAt + BUDDY_READ_MIN_INTERVAL_MS) - Date.now();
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
    const { connection } = report;
    report.sending = true;
    report.lastSentAt = Date.now();
    let confirmed = 0;
    let failure: unknown = null;
    try {
      const response = await this.send(report.deviceId, report.botId, at);
      confirmed = readConfirmedPosition(response) ?? at;
    } catch (error) {
      failure = error ?? new Error();
    }
    report.sending = false;
    if (this.reports.get(keyOf(report.deviceId, report.botId)) !== report) return;
    report.acked = Math.max(report.acked, confirmed);
    if (report.acked >= at) {
      report.failures = 0;
      report.notBefore = 0;
      if (failure === null) this.recordedOutages.delete(report.deviceId);
    } else if (report.connection === connection) {
      report.refused =
        failure !== null &&
        (isUnsupportedChannelError(failure) || isExplicitUnsupportedChannelError(failure));
      if (!report.refused && report.seen === at) this.backOff(report, failure);
    }
    this.flush(report);
  }

  private backOff(report: ReadReport, failure: unknown): void {
    const delay = BUDDY_READ_RETRY_DELAYS_MS[report.failures];
    if (delay !== undefined) {
      report.failures += 1;
      report.notBefore = Date.now() + delay;
      return;
    }
    report.notBefore = Number.POSITIVE_INFINITY;
    if (this.recordedOutages.has(report.deviceId)) return;
    this.recordedOutages.add(report.deviceId);
    const code = (failure as { code?: unknown } | null)?.code;
    diagnosticsReporter.record({
      level: 'warn',
      category: 'sync-error',
      code: 'BUDDY_READ_RETRY_EXHAUSTED',
      message: 'Buddy read retries exhausted',
      runnerId: report.deviceId,
      meta: {
        attempts: report.failures,
        errorCode:
          failure === null
            ? 'READ_NOT_CONFIRMED'
            : classifySyncErrorCode(
                failure instanceof Error ? failure.message : String(failure),
                typeof code === 'string' ? code : undefined,
              ),
      },
    });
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
