export interface ThreadScrollAnchorItem {
  key: string;
  offsetFromContainerTop: number;
}

export interface ThreadScrollSnapshot {
  scrollTop: number;
  visibleAnchors: ThreadScrollAnchorItem[];
  savedAt: number;
  wasNearBottom?: boolean;
}

export interface RestoredScrollPosition {
  top: number;
  matchedAnchor: boolean;
}

const STORAGE_KEY = 'nara_thread_scroll_v1';
const SENTINEL_KEY = 'nara_thread_scroll_v1_gen';
const MAX_SAVED_THREADS = 120;
const MAX_VISIBLE_ANCHORS = 4;
const PERSIST_DEBOUNCE_MS = 250;

let memoryCache: Map<string, ThreadScrollSnapshot> | null = null;
let currentSentinel: string | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

function readSessionStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function makeScrollStoreKey(accountScope: string, threadId: string): string {
  return `${accountScope}\u0000${threadId}`;
}

function roundPx(value: number): number {
  return Math.round(value * 100) / 100;
}

function sanitizeAnchors(raw: unknown): ThreadScrollAnchorItem[] {
  if (!Array.isArray(raw)) return [];
  const out: ThreadScrollAnchorItem[] = [];
  for (const item of raw) {
    if (out.length >= MAX_VISIBLE_ANCHORS) break;
    if (!item || typeof item !== 'object') continue;
    const key = (item as { key?: unknown }).key;
    const offset = (item as { offsetFromContainerTop?: unknown }).offsetFromContainerTop;
    if (typeof key !== 'string' || !key) continue;
    if (typeof offset !== 'number' || !Number.isFinite(offset)) continue;
    out.push({ key, offsetFromContainerTop: roundPx(offset) });
  }
  return out;
}

function sanitizeSnapshot(raw: unknown): ThreadScrollSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const scrollTop = (raw as { scrollTop?: unknown }).scrollTop;
  const savedAt = (raw as { savedAt?: unknown }).savedAt;
  const wasNearBottom = (raw as { wasNearBottom?: unknown }).wasNearBottom;
  if (typeof scrollTop !== 'number' || !Number.isFinite(scrollTop) || scrollTop < 0) return null;
  return {
    scrollTop: Math.max(0, roundPx(scrollTop)),
    visibleAnchors: sanitizeAnchors((raw as { visibleAnchors?: unknown }).visibleAnchors),
    savedAt: typeof savedAt === 'number' && Number.isFinite(savedAt) ? savedAt : 0,
    ...(typeof wasNearBottom === 'boolean' ? { wasNearBottom } : {}),
  };
}

function clearPersistTimer(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
}

function ensureSentinel(storage: Storage): void {
  if (currentSentinel !== null) return;
  currentSentinel = `${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
  try {
    storage.setItem(SENTINEL_KEY, currentSentinel);
  } catch {
    currentSentinel = null;
  }
}

function pruneCache(cache: Map<string, ThreadScrollSnapshot>): void {
  while (cache.size > MAX_SAVED_THREADS) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

function ensureCacheLoaded(): Map<string, ThreadScrollSnapshot> {
  const storage = readSessionStorage();
  if (storage && memoryCache !== null && currentSentinel !== null) {
    let storedSentinel: string | null = null;
    try {
      storedSentinel = storage.getItem(SENTINEL_KEY);
    } catch {
      storedSentinel = null;
    }
    if (storedSentinel !== currentSentinel) {
      clearPersistTimer();
      memoryCache = null;
      currentSentinel = null;
    }
  }
  if (memoryCache !== null) return memoryCache;

  const next = new Map<string, ThreadScrollSnapshot>();
  if (storage) {
    try {
      const storedSentinel = storage.getItem(SENTINEL_KEY);
      if (storedSentinel) currentSentinel = storedSentinel;
      const raw = storage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const entries: Array<[string, ThreadScrollSnapshot]> = [];
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            const snap = sanitizeSnapshot(v);
            if (snap) entries.push([k, snap]);
          }
          entries.sort((a, b) => a[1].savedAt - b[1].savedAt);
          for (const [k, snap] of entries.slice(-MAX_SAVED_THREADS)) {
            next.set(k, snap);
          }
        }
      }
    } catch {
      next.clear();
    }
  }
  memoryCache = next;
  return next;
}

function persistCacheNow(): void {
  clearPersistTimer();
  const storage = readSessionStorage();
  if (!storage || memoryCache === null) return;
  if (currentSentinel !== null) {
    try {
      if (storage.getItem(SENTINEL_KEY) !== currentSentinel) {
        memoryCache = null;
        currentSentinel = null;
        return;
      }
    } catch {
      return;
    }
  } else {
    ensureSentinel(storage);
  }
  try {
    if (memoryCache.size === 0) {
      storage.removeItem(STORAGE_KEY);
    } else {
      storage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(memoryCache.entries())));
    }
  } catch {
    return;
  }
}

export function captureVisibleTranscriptAnchors(
  el: HTMLElement,
  maxAnchors = MAX_VISIBLE_ANCHORS,
): ThreadScrollAnchorItem[] {
  const containerRect = el.getBoundingClientRect();
  if (containerRect.height <= 0) return [];
  const anchors: ThreadScrollAnchorItem[] = [];
  const nodes = el.querySelectorAll<HTMLElement>('[data-transcript-key]');
  for (const node of nodes) {
    const key = node.dataset.transcriptKey;
    if (!key) continue;
    const rect = node.getBoundingClientRect();
    if (rect.bottom > containerRect.top && rect.top < containerRect.bottom) {
      anchors.push({
        key,
        offsetFromContainerTop: roundPx(rect.top - containerRect.top),
      });
      if (anchors.length >= maxAnchors) break;
    } else if (anchors.length > 0 && rect.top >= containerRect.bottom) {
      break;
    }
  }
  return anchors;
}

export function resolveRestoredScrollTop(
  el: HTMLElement,
  snapshot: ThreadScrollSnapshot,
): RestoredScrollPosition {
  const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
  if (snapshot.visibleAnchors.length > 0) {
    const containerRect = el.getBoundingClientRect();
    if (containerRect.height > 0) {
      const nodesByKey = new Map<string, HTMLElement>();
      for (const node of el.querySelectorAll<HTMLElement>('[data-transcript-key]')) {
        const key = node.dataset.transcriptKey;
        if (key) nodesByKey.set(key, node);
      }
      let collapsedFallbackTop: number | null = null;
      for (const candidate of snapshot.visibleAnchors) {
        const node = nodesByKey.get(candidate.key);
        if (!node) continue;
        const nodeRect = node.getBoundingClientRect();
        const currentOffset = nodeRect.top - containerRect.top;
        if (nodeRect.height > 0 && candidate.offsetFromContainerTop + nodeRect.height <= 0) {
          if (collapsedFallbackTop === null) {
            collapsedFallbackTop = Math.max(0, Math.min(el.scrollTop + currentOffset, maxTop));
          }
          continue;
        }
        const targetTop = el.scrollTop + (currentOffset - candidate.offsetFromContainerTop);
        return {
          top: Math.max(0, Math.min(targetTop, maxTop)),
          matchedAnchor: true,
        };
      }
      if (collapsedFallbackTop !== null) {
        return {
          top: collapsedFallbackTop,
          matchedAnchor: true,
        };
      }
    }
  }
  return {
    top: Math.max(0, Math.min(snapshot.scrollTop, maxTop)),
    matchedAnchor: false,
  };
}

export function getThreadScrollSnapshot(
  accountScope: string,
  threadId: string,
): ThreadScrollSnapshot | null {
  if (!threadId) return null;
  const cache = ensureCacheLoaded();
  const key = makeScrollStoreKey(accountScope, threadId);
  const existing = cache.get(key);
  if (!existing) return null;
  cache.delete(key);
  cache.set(key, existing);
  return existing;
}

export function saveThreadScrollSnapshot(
  accountScope: string,
  threadId: string,
  snapshot: ThreadScrollSnapshot,
  opts?: { immediate?: boolean },
): void {
  if (!threadId || !Number.isFinite(snapshot.scrollTop) || snapshot.scrollTop < 0) return;
  const cache = ensureCacheLoaded();
  const storage = readSessionStorage();
  if (storage) ensureSentinel(storage);
  const normalized: ThreadScrollSnapshot = {
    scrollTop: Math.max(0, roundPx(snapshot.scrollTop)),
    visibleAnchors: sanitizeAnchors(snapshot.visibleAnchors),
    savedAt: Number.isFinite(snapshot.savedAt) ? snapshot.savedAt : Date.now(),
    ...(typeof snapshot.wasNearBottom === 'boolean'
      ? { wasNearBottom: snapshot.wasNearBottom }
      : {}),
  };
  const key = makeScrollStoreKey(accountScope, threadId);
  cache.delete(key);
  cache.set(key, normalized);
  pruneCache(cache);
  if (opts?.immediate) {
    persistCacheNow();
  } else if (persistTimer === null) {
    persistTimer = setTimeout(persistCacheNow, PERSIST_DEBOUNCE_MS);
  }
}

export function flushThreadScrollStore(): void {
  persistCacheNow();
}

export function clearThreadScrollStore(accountScope?: string): void {
  const cache = ensureCacheLoaded();
  if (accountScope === undefined) {
    cache.clear();
  } else {
    const prefix = `${accountScope}\u0000`;
    for (const key of [...cache.keys()]) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
  }
  persistCacheNow();
}
