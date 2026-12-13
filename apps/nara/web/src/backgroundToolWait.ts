import type { MessageKey } from './i18n';

export interface BackgroundToolWaitStatus {
  tool: string | null;
  count: number;
}

const WAITING_ONE_RE = /^Waiting for background tool:\s*(.+)$/i;
const WAITING_MANY_RE = /^Waiting for (\d+) background tools:\s*(.+)$/i;
const WAITING_GENERIC_RE = /^Waiting for background tool$/i;

export function parseBackgroundToolWaitStatus(raw: unknown): BackgroundToolWaitStatus | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const manyMatch = WAITING_MANY_RE.exec(trimmed);
  if (manyMatch) {
    const count = Number(manyMatch[1]);
    const tool = manyMatch[2]?.trim() || null;
    if (Number.isInteger(count) && count > 0 && tool) {
      return { count, tool };
    }
  }
  const oneMatch = WAITING_ONE_RE.exec(trimmed);
  if (oneMatch) {
    const tool = oneMatch[1]?.trim() || null;
    if (tool) return { count: 1, tool };
  }
  if (WAITING_GENERIC_RE.test(trimmed)) {
    return { count: 1, tool: null };
  }
  return null;
}

export function sameBackgroundToolWaitStatus(
  a: BackgroundToolWaitStatus | null | undefined,
  b: BackgroundToolWaitStatus | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.count === b.count && a.tool === b.tool;
}

export function formatBackgroundToolWaitStatus(
  status: BackgroundToolWaitStatus,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
): string {
  if (status.tool && status.count > 1) {
    return t('thread.waitingBackgroundTools', { count: status.count, tool: status.tool });
  }
  if (status.tool) {
    return t('thread.waitingBackgroundTool', { tool: status.tool });
  }
  return t('thread.waitingBackgroundToolGeneric');
}
