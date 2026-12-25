import { classifySyncErrorCode } from './diagnosticsClassifiers';
import { extractErrorCode } from './net/channelErrors';

const WARN_THROTTLE_MS = 60_000;
const lastWarnedAt = new Map<string, number>();

export interface WarningDetail {
  op: string;
  stage: string;
  code: string;
}

export function controlledErrorCode(error: unknown): string {
  return classifySyncErrorCode(error instanceof Error ? error.message : undefined, extractErrorCode(error));
}

export function warnThrottled(label: string, detail: WarningDetail, now = Date.now()): void {
  const key = `${detail.op}:${detail.stage}:${detail.code}`;
  const last = lastWarnedAt.get(key);
  if (last !== undefined && now - last < WARN_THROTTLE_MS) return;
  lastWarnedAt.set(key, now);
  console.warn(label, detail);
}

export function resetThrottledWarningsForTest(): void {
  lastWarnedAt.clear();
}
