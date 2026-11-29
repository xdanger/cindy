import type { RawMessage } from './types';

/**
 * Parses message timestamps arriving as epoch ms, epoch seconds, numeric strings,
 * or ISO-8601 strings (the wire format returned by Cindy's `local-db:messages:list`).
 */
export function parseMessageTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 0 && value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric)) {
        return numeric > 0 && numeric < 1e12 ? numeric * 1000 : numeric;
      }
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Unwraps `local-db:messages:list` (or enveloped) payloads into oldest-first
 * chronological order for display.
 *
 * Cindy's `local-db:messages:list` returns pages ordered `createdAt DESC, rowid DESC`
 * with ISO-8601 `createdAt` strings. Comparing `createdAt` numerically without parsing
 * produced `NaN` and left conversations rendered backwards.
 */
export function unwrapMessages(raw: unknown): RawMessage[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const candidate = obj.messages ?? obj.items ?? obj.data;
    if (Array.isArray(candidate)) list = candidate;
  }

  const entries = list
    .filter((item): item is RawMessage => Boolean(item && typeof item === 'object'))
    .map((msg, idx) => ({
      msg,
      idx,
      ts: parseMessageTimestamp(msg.createdAt),
      rowid: typeof msg.rowid === 'number' && Number.isFinite(msg.rowid) ? msg.rowid : null,
    }));

  if (entries.length <= 1) {
    return entries.map((e) => e.msg);
  }

  // Detect whether the incoming page is newest-first so ties without `rowid`
  // preserve true insertion order.
  let firstTs: number | null = null;
  let lastTs: number | null = null;
  for (const e of entries) {
    if (e.ts !== null) {
      if (firstTs === null) firstTs = e.ts;
      lastTs = e.ts;
    }
  }
  const inputIsNewestFirst = firstTs !== null && lastTs !== null && firstTs > lastTs;

  entries.sort((a, b) => {
    if (a.ts !== null && b.ts !== null && a.ts !== b.ts) {
      return a.ts - b.ts;
    }
    if (a.rowid !== null && b.rowid !== null && a.rowid !== b.rowid) {
      return a.rowid - b.rowid;
    }
    return inputIsNewestFirst ? b.idx - a.idx : a.idx - b.idx;
  });

  return entries.map((e) => e.msg);
}
