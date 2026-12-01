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

function extractRawList(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const candidate = obj.messages ?? obj.items ?? obj.data;
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

/**
 * Returns true if Desktop/Host device-link compaction trimmed rows from a
 * `local-db:messages:list` page to fit frame size limits (meaning older rows
 * remain even when fewer rows than `limit` were returned).
 */
export function hasRemoteRowsTrimmed(raw: unknown): boolean {
  for (const item of extractRawList(raw)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const meta = (item as { agentMeta?: unknown }).agentMeta;
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
      if ((meta as { remoteRowsTrimmed?: unknown }).remoteRowsTrimmed === true) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Extracts `session.clearedAt` as epoch ms (or `null` when unset).
 * Used to invalidate cached older history chunks after `/clear`.
 */
export function extractSessionClearedAt(
  session: Record<string, unknown> | null | undefined,
): number | null {
  if (!session || typeof session !== 'object') return null;
  return parseMessageTimestamp(session.clearedAt);
}

/**
 * Collects every message identifier (`clientId`, `clientIds`, `id`, `ids`) carried
 * by a `local-db:messages:deleted` push payload.
 */
export function extractDeletedMessageIds(payload: unknown): Set<string> {
  const out = new Set<string>();
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return out;
  const p = payload as Record<string, unknown>;
  const add = (val: unknown) => {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed) out.add(trimmed);
    }
  };
  add(p.clientId);
  add(p.id);
  if (Array.isArray(p.clientIds)) {
    for (const item of p.clientIds) add(item);
  }
  if (Array.isArray(p.ids)) {
    for (const item of p.ids) add(item);
  }
  return out;
}

/**
 * Removes messages whose `id` or `clientId` appears in `deletedIds`.
 */
export function removeDeletedMessages(
  messages: readonly RawMessage[],
  deletedIds: ReadonlySet<string>,
): RawMessage[] {
  if (deletedIds.size === 0 || messages.length === 0) return messages as RawMessage[];
  let changed = false;
  const kept: RawMessage[] = [];
  for (const msg of messages) {
    if ((msg.id && deletedIds.has(msg.id)) || (msg.clientId && deletedIds.has(msg.clientId))) {
      changed = true;
      continue;
    }
    kept.push(msg);
  }
  return changed ? kept : (messages as RawMessage[]);
}

/**
 * Resolves an unwrapped oldest-first page and accurate `hasMoreOlder` flag from a
 * `local-db:messages:list` payload.
 *
 * When `requestedLimit > pageSize` (the `limit + 1` probe pattern), receiving
 * `> pageSize` rows proves older rows exist with zero extra round-trip, and the
 * oldest probe row is dropped so the next `before` cursor fetches it cleanly.
 */
export function resolvePagedMessages(
  raw: unknown,
  pageSize: number,
  requestedLimit: number,
): { messages: RawMessage[]; hasMoreOlder: boolean } {
  const safePageSize = Math.max(1, pageSize);
  const trimmed = hasRemoteRowsTrimmed(raw);
  const unwrapped = unwrapMessages(raw);
  if (requestedLimit > safePageSize) {
    if (unwrapped.length > safePageSize) {
      return {
        messages: unwrapped.slice(unwrapped.length - safePageSize),
        hasMoreOlder: true,
      };
    }
    return {
      messages: unwrapped,
      hasMoreOlder: trimmed,
    };
  }
  return {
    messages: unwrapped,
    hasMoreOlder: trimmed || unwrapped.length >= safePageSize,
  };
}

export interface OlderMessagesCursor {
  beforeId?: string;
  beforeTs?: number;
  beforeRowid?: number;
}

/**
 * Finds the oldest persisted message cursor suitable for `local-db:messages:list`
 * (`before` message ID preferred, falling back to `beforeTs`).
 * Skips optimistic-only messages that lack a server-assigned `id`.
 */
export function findOldestMessageCursor(
  messages: readonly RawMessage[],
): OlderMessagesCursor | null {
  let fallbackTs: number | undefined;
  for (const msg of messages) {
    const ts = parseMessageTimestamp(msg.createdAt);
    if (ts !== null && (fallbackTs === undefined || ts < fallbackTs)) {
      fallbackTs = ts;
    }
    const id = typeof msg.id === 'string' ? msg.id.trim() : '';
    if (id) {
      const rowid =
        typeof msg.rowid === 'number' && Number.isFinite(msg.rowid) ? msg.rowid : undefined;
      return {
        beforeId: id,
        ...(ts !== null ? { beforeTs: ts } : {}),
        ...(rowid !== undefined ? { beforeRowid: rowid } : {}),
      };
    }
  }
  if (fallbackTs !== undefined) {
    return { beforeTs: fallbackTs };
  }
  return null;
}

function sameMessageIdentity(a: RawMessage, b: RawMessage): boolean {
  if (a.id && b.id && a.id === b.id) return true;
  if (a.clientId && b.clientId && a.clientId === b.clientId) return true;
  return false;
}

/**
 * Filters an incoming older page against the requested cursor and any already-loaded
 * messages. Protects against Desktop's missing-cursor fallback (where an unknown
 * `before` ID causes `local-db:messages:list` to return the newest page instead).
 */
export function filterStrictlyOlderMessages(
  incoming: readonly RawMessage[],
  cursor: OlderMessagesCursor,
  existing: readonly RawMessage[] = [],
): { messages: RawMessage[]; rejectedNewerThanCursor: boolean } {
  const existingIds = new Set<string>();
  const existingClientIds = new Set<string>();
  for (const m of existing) {
    if (m.id) existingIds.add(m.id);
    if (m.clientId) existingClientIds.add(m.clientId);
  }
  if (cursor.beforeId) existingIds.add(cursor.beforeId);

  const kept: RawMessage[] = [];
  let rejectedNewerThanCursor = false;

  for (const msg of incoming) {
    if (msg.id && existingIds.has(msg.id)) continue;
    if (msg.clientId && existingClientIds.has(msg.clientId)) continue;

    if (cursor.beforeTs !== undefined) {
      const ts = parseMessageTimestamp(msg.createdAt);
      if (ts !== null) {
        if (ts > cursor.beforeTs) {
          rejectedNewerThanCursor = true;
          continue;
        }
        if (
          ts === cursor.beforeTs &&
          cursor.beforeRowid !== undefined &&
          typeof msg.rowid === 'number' &&
          Number.isFinite(msg.rowid) &&
          msg.rowid >= cursor.beforeRowid
        ) {
          rejectedNewerThanCursor = true;
          continue;
        }
      }
    }

    if (msg.id) existingIds.add(msg.id);
    if (msg.clientId) existingClientIds.add(msg.clientId);
    kept.push(msg);
  }

  return { messages: kept, rejectedNewerThanCursor };
}

/**
 * Prepends older messages before `current`, deduplicating by `id` / `clientId`
 * (preferring the existing entry in `current` on identity collision) and
 * preserving chronological oldest-first order.
 */
export function mergeOlderMessages(
  older: readonly RawMessage[],
  current: readonly RawMessage[],
): { merged: RawMessage[]; addedCount: number } {
  if (older.length === 0) {
    return { merged: current as RawMessage[], addedCount: 0 };
  }
  const existingIds = new Set<string>();
  const existingClientIds = new Set<string>();
  for (const m of current) {
    if (m.id) existingIds.add(m.id);
    if (m.clientId) existingClientIds.add(m.clientId);
  }

  const prefix: RawMessage[] = [];
  for (const msg of older) {
    if (msg.id && existingIds.has(msg.id)) continue;
    if (msg.clientId && existingClientIds.has(msg.clientId)) continue;
    if (msg.id) existingIds.add(msg.id);
    if (msg.clientId) existingClientIds.add(msg.clientId);
    prefix.push(msg);
  }

  if (prefix.length === 0) {
    return { merged: current as RawMessage[], addedCount: 0 };
  }
  return {
    merged: [...prefix, ...current],
    addedCount: prefix.length,
  };
}

/**
 * Reconciles a freshly fetched latest page against already-loaded messages in the
 * same thread without wiping out previously loaded older history when contiguous.
 *
 * Contiguity & freshness invariants:
 * - If `clearedAt` changed (e.g. `/clear`), older history is discarded.
 * - If `!freshHasMoreOlder`, the fresh page is the complete authoritative history
 *   (any older rows from pre-rewind / pre-clear are discarded).
 * - If `freshHasMoreOlder` and the oldest message of `freshPage` exists in
 *   `prevMessages`, everything strictly older in `prevMessages` is preserved
 *   contiguous with `freshPage` and `prevHasMoreOlder` is retained (so reaching
 *   the start of history is never forgotten by a tail refresh).
 * - Otherwise (gap > 1 page or unrelated thread), replace with `freshPage`.
 */
export function mergeFreshLatestPage(input: {
  prevMessages: readonly RawMessage[];
  prevHasMoreOlder?: boolean;
  prevClearedAt: number | null;
  freshPage: readonly RawMessage[];
  freshHasMoreOlder: boolean;
  freshClearedAt: number | null;
}): {
  messages: RawMessage[];
  hasMoreOlder: boolean;
  preservedOlder: boolean;
} {
  const {
    prevMessages,
    prevHasMoreOlder,
    prevClearedAt,
    freshPage,
    freshHasMoreOlder,
    freshClearedAt,
  } = input;

  if (prevClearedAt !== freshClearedAt) {
    return {
      messages: [...freshPage],
      hasMoreOlder: freshHasMoreOlder,
      preservedOlder: false,
    };
  }

  if (!freshHasMoreOlder) {
    return {
      messages: [...freshPage],
      hasMoreOlder: false,
      preservedOlder: false,
    };
  }

  if (prevMessages.length === 0 || freshPage.length === 0) {
    return {
      messages: [...freshPage],
      hasMoreOlder: freshHasMoreOlder,
      preservedOlder: false,
    };
  }

  const freshOldest = freshPage[0]!;
  const overlapIdx = prevMessages.findIndex((m) => sameMessageIdentity(m, freshOldest));
  if (overlapIdx <= 0) {
    // Either no overlap (gap / rewind) or `freshOldest` is already the very oldest
    // loaded message (so `freshPage` supersedes everything from index 0 onward and
    // Desktop's `freshHasMoreOlder` is authoritative).
    return {
      messages: [...freshPage],
      hasMoreOlder: freshHasMoreOlder,
      preservedOlder: false,
    };
  }

  const freshIds = new Set<string>();
  const freshClientIds = new Set<string>();
  for (const m of freshPage) {
    if (m.id) freshIds.add(m.id);
    if (m.clientId) freshClientIds.add(m.clientId);
  }

  const olderPrefix = prevMessages.slice(0, overlapIdx).filter((m) => {
    if (m.id && freshIds.has(m.id)) return false;
    if (m.clientId && freshClientIds.has(m.clientId)) return false;
    return true;
  });

  if (olderPrefix.length === 0) {
    return {
      messages: [...freshPage],
      hasMoreOlder: prevHasMoreOlder ?? freshHasMoreOlder,
      preservedOlder: false,
    };
  }

  return {
    messages: [...olderPrefix, ...freshPage],
    hasMoreOlder: prevHasMoreOlder ?? freshHasMoreOlder,
    preservedOlder: true,
  };
}

/**
 * Applies a background SWR revalidation result for an older history page onto the
 * currently loaded transcript.
 *
 * When `anchorId` is still present, splits strictly before `anchorId`. If `anchorId`
 * itself was already deleted by another concurrent revalidation or latest-page refresh,
 * falls back to the surviving boundary of `previousIds` so revalidated deletions inside
 * the earlier page are never dropped. Returns `null` if the revalidated span is no
 * longer loaded in `current` (e.g. trimmed away).
 */
export function applyRevalidatedOlderPage(
  current: readonly RawMessage[],
  reval: {
    anchorId: string;
    previousIds: readonly string[];
    messages: readonly RawMessage[];
    hasMoreOlder: boolean;
  },
): { messages: RawMessage[]; syncHasMoreOlder: boolean; hasMoreOlder: boolean } | null {
  const prevIdSet = new Set(reval.previousIds);
  const anchorIdx = current.findIndex((m) => m.id === reval.anchorId);
  let splitIdx = anchorIdx;

  if (splitIdx >= 0) {
    if (splitIdx === 0 && reval.previousIds.length > 0) {
      return null;
    }
  } else {
    if (prevIdSet.size === 0) return null;
    let lastPrevIdx = -1;
    for (let i = current.length - 1; i >= 0; i -= 1) {
      const m = current[i]!;
      if ((m.id && prevIdSet.has(m.id)) || (m.clientId && prevIdSet.has(m.clientId))) {
        lastPrevIdx = i;
        break;
      }
    }
    if (lastPrevIdx < 0) return null;
    splitIdx = lastPrevIdx + 1;
  }

  const beforeAnchor = current.slice(0, splitIdx);
  const fromAnchor = current.slice(splitIdx);
  const keptBefore = beforeAnchor.filter(
    (m) => !(m.id && prevIdSet.has(m.id)) && !(m.clientId && prevIdSet.has(m.clientId)),
  );
  // Deduplicate against `fromAnchor` first (newer live state wins), then drop any
  // overlapping rows from `keptBefore` so freshly revalidated rows win when a remote
  // deletion shifts the revalidated window backward into earlier loaded pages.
  const fromAnchorIds = new Set<string>();
  for (const m of fromAnchor) {
    if (m.id) fromAnchorIds.add(m.id);
    if (m.clientId) fromAnchorIds.add(m.clientId);
  }
  const replacementSlice = reval.messages.filter(
    (m) => !(m.id && fromAnchorIds.has(m.id)) && !(m.clientId && fromAnchorIds.has(m.clientId)),
  );
  const replacementIds = new Set<string>();
  for (const m of replacementSlice) {
    if (m.id) replacementIds.add(m.id);
    if (m.clientId) replacementIds.add(m.clientId);
  }
  const dedupedKeptBefore = keptBefore.filter(
    (m) => !(m.id && replacementIds.has(m.id)) && !(m.clientId && replacementIds.has(m.clientId)),
  );
  const nextPrefix = unwrapMessages([...dedupedKeptBefore, ...replacementSlice]);
  return {
    messages: [...nextPrefix, ...fromAnchor],
    syncHasMoreOlder: dedupedKeptBefore.length === 0,
    hasMoreOlder: reval.hasMoreOlder,
  };
}
