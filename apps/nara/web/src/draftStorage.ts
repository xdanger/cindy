import type { NaraAttachmentCategory, NaraSerializedAttachment } from './attachments';
import { openBroadcastChannel } from './browserUtils';
import { isRecord } from './record';
import { getDefaultLocalStorage, readStorageItem } from './scopedStorage';

export function matchesAccountScopePrefix(scope: string, candidate: string): boolean {
  return candidate === scope || candidate.startsWith(`${scope}:`);
}

export function encodeScopedStorageKey(prefix: string, scope: string, subKey?: string): string {
  const encodedScope = encodeURIComponent(scope);
  return subKey === undefined ? `${prefix}${encodedScope}` : `${prefix}${encodedScope}::${encodeURIComponent(subKey)}`;
}

export function decodeScopedStorageKey(prefix: string, key: string): string | null {
  if (!key.startsWith(prefix)) return null;
  try {
    const scope = decodeURIComponent(key.slice(prefix.length));
    return scope || null;
  } catch {
    return null;
  }
}

export function decodeScopedSubStorageKey(
  prefix: string,
  key: string,
): { scope: string; subKey: string } | null {
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const sep = rest.indexOf('::');
  if (sep <= 0) return null;
  try {
    const scope = decodeURIComponent(rest.slice(0, sep));
    const subKey = decodeURIComponent(rest.slice(sep + 2));
    if (!scope || !subKey) return null;
    return { scope, subKey };
  } catch {
    return null;
  }
}

export function makeCompositeKey(scope: string, id: string): string {
  return `${scope}\u0000${id}`;
}

export function splitCompositeKey(key: string): { scope: string; id: string } | null {
  const sep = key.indexOf('\u0000');
  if (sep <= 0) return null;
  return { scope: key.slice(0, sep), id: key.slice(sep + 1) };
}

export function sanitizeAttachmentCategory(raw: unknown): NaraAttachmentCategory {
  return raw === 'image' || raw === 'pdf' || raw === 'text' || raw === 'office' || raw === 'file'
    ? raw
    : 'file';
}

export function sanitizeSerializedAttachment(
  raw: unknown,
  opts?: { requirePositiveSafeSize?: boolean },
): NaraSerializedAttachment | null {
  if (!isRecord(raw)) return null;
  const obj = raw as Partial<NaraSerializedAttachment>;
  if (
    typeof obj.name !== 'string' ||
    typeof obj.path !== 'string' ||
    !obj.path ||
    typeof obj.mimeType !== 'string' ||
    typeof obj.size !== 'number'
  ) {
    return null;
  }
  if (opts?.requirePositiveSafeSize && (!Number.isSafeInteger(obj.size) || obj.size <= 0)) {
    return null;
  }
  return {
    id: typeof obj.id === 'string' && obj.id ? obj.id : obj.path,
    name: obj.name,
    path: obj.path,
    ext: typeof obj.ext === 'string' ? obj.ext : '',
    size: obj.size,
    sha256: typeof obj.sha256 === 'string' ? obj.sha256 : '',
    category: sanitizeAttachmentCategory(obj.category),
    mimeType: obj.mimeType,
    originalName:
      typeof obj.originalName === 'string' && obj.originalName ? obj.originalName : obj.name,
    ...(typeof obj.url === 'string' && obj.url ? { url: obj.url } : {}),
    ...(obj.pathOrigin === 'desktop-host' ? { pathOrigin: 'desktop-host' as const } : {}),
  };
}

export function readJsonFromLocalStorage<T>(
  key: string,
  sanitize: (raw: unknown) => T | null,
): T | null {
  const raw = readStorageItem(getDefaultLocalStorage(), key);
  if (!raw) return null;
  try {
    return sanitize(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function writeJsonToLocalStorage(key: string, value: unknown): boolean {
  const storage = getDefaultLocalStorage();
  if (!storage) return false;
  try {
    storage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function listLocalStorageKeys(predicate: (key: string) => boolean): string[] {
  const storage = getDefaultLocalStorage();
  if (!storage) return [];
  const keys: string[] = [];
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key && predicate(key)) {
        keys.push(key);
      }
    }
  } catch {
    return keys;
  }
  return keys;
}

export function removeLocalStorageKeys(predicate: (key: string) => boolean): void {
  const storage = getDefaultLocalStorage();
  if (!storage) return;
  for (const key of listLocalStorageKeys(predicate)) {
    try {
      storage.removeItem(key);
    } catch {
      continue;
    }
  }
}

export class DebouncedKeyedScheduler {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  has(key: string): boolean {
    return this.timers.has(key);
  }

  keys(): IterableIterator<string> {
    return this.timers.keys();
  }

  schedule(key: string, delayMs: number, task: () => void): void {
    this.cancel(key);
    const timer = setTimeout(() => {
      this.timers.delete(key);
      task();
    }, delayMs);
    this.timers.set(key, timer);
  }

  cancel(key: string): void {
    const existing = this.timers.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.timers.delete(key);
    }
  }

  flush(onFlush: (key: string) => void): void {
    for (const [key, timer] of [...this.timers.entries()]) {
      clearTimeout(timer);
      this.timers.delete(key);
      onFlush(key);
    }
  }

  clearAll(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }
}

export interface CrossTabDraftTransportOptions<TMessage> {
  channelName: string;
  onMessage: (message: TMessage) => void;
  onChannelOpen?: () => void;
  onStorageValue: (key: string, newValue: string) => void;
  onPageFlush: () => void;
}

export class CrossTabDraftTransport<TMessage> {
  private readonly options: CrossTabDraftTransportOptions<TMessage>;
  private channel: BroadcastChannel | null = null;
  private boundStorageHandler: ((event: StorageEvent) => void) | null = null;
  private boundFlushHandler: (() => void) | null = null;
  private started = false;

  constructor(options: CrossTabDraftTransportOptions<TMessage>) {
    this.options = options;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.channel = openBroadcastChannel<TMessage>(this.options.channelName, (data) => {
      this.options.onMessage(data);
    });
    if (this.channel) {
      this.options.onChannelOpen?.();
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      this.boundStorageHandler = (event: StorageEvent) => {
        if (!event.key || !event.newValue) return;
        this.options.onStorageValue(event.key, event.newValue);
      };
      this.boundFlushHandler = () => {
        this.options.onPageFlush();
      };
      window.addEventListener('storage', this.boundStorageHandler);
      window.addEventListener('pagehide', this.boundFlushHandler);
      window.addEventListener('beforeunload', this.boundFlushHandler);
    }
  }

  broadcast(message: TMessage): void {
    try {
      this.channel?.postMessage(message);
    } catch {
      return;
    }
  }

  stop(): void {
    this.started = false;
    try {
      this.channel?.close();
    } catch {
      this.channel = null;
    }
    this.channel = null;
    if (typeof window !== 'undefined') {
      if (this.boundStorageHandler) {
        window.removeEventListener('storage', this.boundStorageHandler);
      }
      if (this.boundFlushHandler) {
        window.removeEventListener('pagehide', this.boundFlushHandler);
        window.removeEventListener('beforeunload', this.boundFlushHandler);
      }
    }
    this.boundStorageHandler = null;
    this.boundFlushHandler = null;
  }
}

export function addKeyedListener<T>(
  listeners: Map<string, Set<(value: T) => void>>,
  key: string,
  listener: (value: T) => void,
): () => void {
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = listeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listeners.delete(key);
    }
  };
}

export function emitToKeyedListeners<T>(
  listeners: Map<string, Set<(value: T) => void>>,
  key: string,
  value: T,
  clone: (value: T) => T,
): void {
  const set = listeners.get(key);
  if (!set || set.size === 0) return;
  const copy = clone(value);
  for (const listener of [...set]) {
    try {
      listener(copy);
    } catch {
      continue;
    }
  }
}

export function mergeDeferredAttachments<T>(
  baselineKeys: ReadonlySet<string>,
  currentStored: readonly T[],
  incomingLocal: readonly T[],
  getKey: (item: T) => string,
): T[] {
  const storedKeys = new Set(currentStored.map(getKey));
  const keptLocal = incomingLocal.filter((item) => {
    const itemKey = getKey(item);
    return !baselineKeys.has(itemKey) || storedKeys.has(itemKey);
  });
  const keptKeys = new Set(keptLocal.map(getKey));
  const remoteUnseen = currentStored.filter((item) => {
    const itemKey = getKey(item);
    return !baselineKeys.has(itemKey) && !keptKeys.has(itemKey);
  });
  return [...remoteUnseen, ...keptLocal];
}

export interface ImeDraftHold<TPayload> {
  staged: TPayload | null;
  hasDeferredRemote: boolean;
  flushed: boolean;
  authoritativeText: string | undefined;
  baselineAttachmentKeys: Set<string> | undefined;
}

export interface DrainedImeDraft<TPayload> {
  payload: TPayload;
  hasDeferredRemote: boolean;
}

export class ImeDraftHoldMap<TPayload> {
  private readonly entries = new Map<string, ImeDraftHold<TPayload>>();

  isHeld(key: string): boolean {
    return this.entries.has(key);
  }

  hasDeferredRemote(key: string): boolean {
    return this.entries.get(key)?.hasDeferredRemote === true;
  }

  mergeLocalAttachments<T>(
    key: string,
    currentStored: readonly T[],
    incomingLocal: readonly T[],
    getKey: (item: T) => string,
  ): T[] {
    const existing = this.entries.get(key);
    if (!existing?.baselineAttachmentKeys) return [...incomingLocal];
    const merged = mergeDeferredAttachments(
      existing.baselineAttachmentKeys,
      currentStored,
      incomingLocal,
      getKey,
    );
    existing.baselineAttachmentKeys = new Set(incomingLocal.map(getKey));
    return merged;
  }

  begin(key: string): void {
    if (!this.entries.has(key)) {
      this.entries.set(key, {
        staged: null,
        hasDeferredRemote: false,
        flushed: false,
        authoritativeText: undefined,
        baselineAttachmentKeys: undefined,
      });
    }
  }

  stage(key: string, payload: TPayload): boolean {
    const existing = this.entries.get(key);
    if (!existing) return false;
    existing.staged = payload;
    return true;
  }

  clearStaged(key: string): boolean {
    const existing = this.entries.get(key);
    if (!existing) return false;
    existing.staged = null;
    return true;
  }

  deferRemoteIfHeld(
    key: string,
    remoteText: string,
    previousAttachmentKeys?: readonly string[],
  ): boolean {
    const existing = this.entries.get(key);
    if (!existing) return false;
    if (!existing.hasDeferredRemote && previousAttachmentKeys) {
      existing.baselineAttachmentKeys = new Set(previousAttachmentKeys);
    }
    existing.hasDeferredRemote = true;
    existing.authoritativeText = remoteText;
    return true;
  }

  release(key: string): ImeDraftHold<TPayload> | null {
    const existing = this.entries.get(key) ?? null;
    this.entries.delete(key);
    return existing;
  }

  drainStaged(
    readAuthoritativeText: (key: string) => string,
  ): Array<[string, DrainedImeDraft<TPayload>]> {
    const out: Array<[string, DrainedImeDraft<TPayload>]> = [];
    for (const [key, entry] of this.entries.entries()) {
      if (entry.staged !== null) {
        if (!entry.flushed) {
          entry.authoritativeText = readAuthoritativeText(key);
          entry.flushed = true;
        }
        out.push([key, { payload: entry.staged, hasDeferredRemote: entry.hasDeferredRemote }]);
        entry.staged = null;
      }
    }
    return out;
  }

  deleteMatching(predicate: (key: string) => boolean): void {
    for (const key of [...this.entries.keys()]) {
      if (predicate(key)) {
        this.entries.delete(key);
      }
    }
  }

  clear(): void {
    this.entries.clear();
  }
}
