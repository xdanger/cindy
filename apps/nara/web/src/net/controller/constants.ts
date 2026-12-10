import { parseRetryAfterMs } from '../../browserUtils';
import {
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_UNSENT_INPUTS_V1,
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  type DeviceLinkConnectionIssue,
} from '@cindy/device-link';
import { AUTH_REQUEST_TIMEOUT_MS } from '../browserAuth';
import type { RunnerDevice } from '../../types';

export interface DeviceListSnapshotMeta {
  seq?: number;
  directoryConfirmed: boolean;
  allDirectoriesConfirmed?: boolean;
  presenceEpoch: number;
  interruptedBySuspend?: boolean;
}

const deviceListMetaByResult = new WeakMap<readonly RunnerDevice[], DeviceListSnapshotMeta>();

export function attachDeviceListSnapshotMeta<T extends readonly RunnerDevice[]>(
  devices: T,
  meta: DeviceListSnapshotMeta,
): T {
  deviceListMetaByResult.set(devices, meta);
  return devices;
}

export function getDeviceListSnapshotMeta(
  devices: readonly RunnerDevice[],
): DeviceListSnapshotMeta | undefined {
  return deviceListMetaByResult.get(devices);
}

export const AGENT_NET_STORAGE_PREFIX = 'nara_agent_net_id_v2_';
export const RENEWAL_MARGIN_MS = 24 * 60 * 60_000;
export const APP_VERSION = '0.9.0-web';
export const DEFAULT_MEDIA_RETRY_DELAY_MS = 500;
export const VISIBLE_SUSPEND_EPOCH_THRESHOLD_MS = 10_000;
export const FOREGROUND_SUSPEND_RESTART_THRESHOLD_MS = 20_000;
export const HIDDEN_SUSPEND_EPOCH_THRESHOLD_MS = 90_000;
export const HIDDEN_SUSPEND_CHECK_INTERVAL_MS = 5_000;
export const FOREGROUND_RESUME_DEDUP_MS = 1_000;
export const HIDDEN_RELAY_PROBE_DEDUP_MS = 15_000;
export const CONNECT_READY_TIMEOUT_MS = 12_000;
export const LINK_OPEN_BUDGET_MS = 30_000;
export const MAX_AGENT_NET_SESSION_DROP_RETRIES = 2;
export const AGENT_NET_SESSION_DROP_RECOVERY_WAIT_MS = 11_000;
export const LEGACY_PROXY_UPLOAD_MAX_BYTES = 95 * 1024 * 1024;
export const MAX_LEGACY_UPLOAD_RETRY_AFTER_MS = 10_000;
export const DIRECTORY_DISCOVERY_TTL_MS = 10_000;
export const AGENT_NET_NODE_SENTINEL_TOKEN = 'agent-net-browser-node';
export const AUTH_TOKEN_WAIT_TIMEOUT_MS = AUTH_REQUEST_TIMEOUT_MS * 2;
export const LEGACY_FALLBACK_TOKEN_TIMEOUT_MS = AUTH_TOKEN_WAIT_TIMEOUT_MS;
export const OFFICIAL_FETCH_DEFAULT_TIMEOUT_MS = 18_000;
export const DIRECTORY_FETCH_TIMEOUT_MS = 10_000;

export const HISTORY_VIEW_CHANNELS = new Set([
  'local-db:messages:view',
  'local-db:messages:work-details',
  'local-db:messages:view-intent',
]);

export const CONTROLLER_CAPABILITIES = [
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
  CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
  CONTROLLER_CAPABILITY_UNSENT_INPUTS_V1,
];

export function parseRetryAfterHeaderMs(raw: string | null): number | null {
  return parseRetryAfterMs(raw, {
    allowZeroSeconds: true,
    integerSecondsOnly: true,
  });
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    }
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function normalizeLastSeenAt(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

export function normalizeConnectionIssue(
  issue: DeviceLinkConnectionIssue | null,
  source: 'primary' | 'legacy',
): DeviceLinkConnectionIssue | null {
  if (!issue || issue.kind !== 'device-removed' || issue.detail) return issue;
  const detail =
    source === 'legacy'
      ? issue.closeCode === 4410
        ? 'legacy-4410'
        : 'legacy-device-removed'
      : issue.closeCode === 4410
        ? 'primary-4410'
        : 'primary-device-removed';
  return { ...issue, detail };
}

export function sameConnectionIssue(
  a: DeviceLinkConnectionIssue | null,
  b: DeviceLinkConnectionIssue | null,
): boolean {
  return (a?.kind ?? null) === (b?.kind ?? null) && (a?.detail ?? null) === (b?.detail ?? null);
}
