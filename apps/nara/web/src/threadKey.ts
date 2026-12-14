import { asRecord } from './record';
import type { OrcaRemoteLeadInfo } from './types';

export function makeThreadKey(executorId: string, sessionId: string): string {
  return `${executorId}::${sessionId}`;
}

export function parseThreadKey(threadKey: string): { executorId: string; sessionId: string } | null {
  const idx = threadKey.indexOf('::');
  if (idx <= 0 || idx === threadKey.length - 2) return null;
  return {
    executorId: threadKey.slice(0, idx),
    sessionId: threadKey.slice(idx + 2),
  };
}

export function parseOrcaRemoteLead(raw: unknown): OrcaRemoteLeadInfo | null {
  if (!raw) return null;
  let value = raw;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const obj = asRecord(value);
  if (!obj) return null;
  const leadDeviceId =
    typeof obj.leadDeviceId === 'string' && obj.leadDeviceId.trim()
      ? obj.leadDeviceId.trim()
      : null;
  const leadSessionId =
    typeof obj.leadSessionId === 'string' && obj.leadSessionId.trim()
      ? obj.leadSessionId.trim()
      : null;
  if (!leadDeviceId || !leadSessionId) return null;
  return {
    leadDeviceId,
    leadDeviceName:
      typeof obj.leadDeviceName === 'string' && obj.leadDeviceName.trim()
        ? obj.leadDeviceName.trim()
        : null,
    leadSessionId,
    leadTitle:
      typeof obj.leadTitle === 'string' && obj.leadTitle.trim() ? obj.leadTitle.trim() : null,
    workerLabel:
      typeof obj.workerLabel === 'string' && obj.workerLabel.trim()
        ? obj.workerLabel.trim()
        : null,
    releasedAt:
      typeof obj.releasedAt === 'number' && Number.isFinite(obj.releasedAt)
        ? obj.releasedAt
        : null,
  };
}

export function isThreadOnDevice(threadKey: string, deviceId: string): boolean {
  return threadKey.startsWith(`${deviceId}::`);
}
