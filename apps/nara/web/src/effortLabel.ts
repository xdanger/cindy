import type { MessageKey } from './i18n/en';

const EFFORT_LABEL_KEYS: ReadonlyMap<string, MessageKey> = new Map([
  ['minimal', 'newThread.effort.minimal'],
  ['low', 'newThread.effort.low'],
  ['medium', 'newThread.effort.medium'],
  ['high', 'newThread.effort.high'],
  ['xhigh', 'newThread.effort.xhigh'],
  ['max', 'newThread.effort.max'],
  ['ultra', 'newThread.effort.ultra'],
  ['persistent', 'newThread.effort.persistent'],
]);

export function getEffortLabelKey(effort: string | null | undefined): MessageKey | undefined {
  const normalized = effort?.trim().toLowerCase();
  return normalized ? EFFORT_LABEL_KEYS.get(normalized) : undefined;
}

export function formatEffortLabel(effort: string, t: (key: MessageKey) => string): string {
  const trimmed = effort.trim();
  const key = getEffortLabelKey(trimmed);
  if (key) return t(key);
  return trimmed ? trimmed[0]!.toUpperCase() + trimmed.slice(1) : '';
}
