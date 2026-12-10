import { parseRetryAfterMs as parseRetryAfterHeader } from './browserUtils';
import {
  DIAGNOSTICS_ENABLED_KEY,
  DIAGNOSTICS_QUEUE_PREFIX,
  adoptPersistedOrphanedQueues,
  clearAllPersistedDiagnosticQueues,
  hasPersistedTabQueue,
  readDiagnosticsReportingEnabled,
  reclaimPersistedOwnQueue,
  writeDiagnosticsReportingEnabled,
  writePersistedTabQueue,
  type QueuedDiagnosticEntry,
} from './diagnosticsQueueStorage';
import {
  MAX_DIAGNOSTIC_MESSAGE_CHARS,
  MAX_DIAGNOSTIC_STACK_CHARS,
  extractErrorMessageAndStack,
  redactDiagnosticText,
  sanitizeDiagnosticCode,
  sanitizeDiagnosticMeta,
  sanitizeDiagnosticRoute,
  sanitizeDiagnosticRunnerId,
  truncateDiagnosticText,
  utf8ByteLength,
  type DiagnosticBatchPayload,
  type DiagnosticCategory,
  type DiagnosticEvent,
  type DiagnosticEventInput,
  type DiagnosticLevel,
  type DiagnosticMetaValue,
  type DiagnosticsAuthContext,
  type DiagnosticsReporterOptions,
  type DiagnosticsReporterStatus,
  type DiagnosticsUploadOutcome,
} from './diagnosticsRedaction';
import { getDefaultLocalStorage } from './scopedStorage';
import { getOrCreateShellSingleton } from './shellHost';
import type { SyncDiagnosticsState } from './syncDiagnostics';
import type { ControllerStatus } from './types';
import { getCurrentBuildVersion } from './versionUpdate';

export {
  bucketMediaSizeBytes,
  classifyMediaUploadErrorCode,
  classifySyncErrorCode,
  sanitizeMediaUploadDiagnosticErrorCode,
} from './diagnosticsClassifiers';
export {
  DIAGNOSTICS_ENABLED_KEY,
  DIAGNOSTICS_LEGACY_QUEUE_KEY,
  DIAGNOSTICS_QUEUE_PREFIX,
  readDiagnosticsReportingEnabled,
  writeDiagnosticsReportingEnabled,
} from './diagnosticsQueueStorage';
export {
  extractErrorMessageAndStack,
  redactDiagnosticText,
  sanitizeDiagnosticRoute,
  type DiagnosticBatchPayload,
  type DiagnosticCategory,
  type DiagnosticEvent,
  type DiagnosticEventInput,
  type DiagnosticLevel,
  type DiagnosticMetaValue,
  type DiagnosticsAuthContext,
  type DiagnosticsReporterOptions,
  type DiagnosticsReporterStatus,
  type DiagnosticsUploadOutcome,
} from './diagnosticsRedaction';

const MAX_MEMORY_QUEUE = 100;
const MAX_BATCH_EVENTS = 50;
const MAX_BATCH_BYTES = 28 * 1024;
const DEDUPE_WINDOW_MS = 10_000;
const ERROR_FLUSH_DEBOUNCE_MS = 2_000;
const PERIODIC_FLUSH_MS = 30_000;
const BACKOFF_STEPS_MS = [15_000, 60_000, 300_000] as const;

const DEDUPE_META_KEYS = [
  'tabRole',
  'leaderBuildVersion',
  'service',
  'code',
  'disposition',
  'region',
  'action',
  'wasOpen',
  'issueDetail',
] as const;

type DiagnosticsAuthProvider = (opts?: {
  forceRefresh?: boolean;
}) => Promise<DiagnosticsAuthContext | null>;

function parseDiagnosticsRetryAfterMs(headerValue: string | null, nowMs: number): number {
  return (
    parseRetryAfterHeader(headerValue, {
      nowMs,
      maxMs: 3_600_000,
      ignorePastDate: true,
    }) ?? 0
  );
}

function generateShortId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(8);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function isSelfDiagnosticsCspViolation(endpoint: string, blockedURI: string): boolean {
  try {
    const baseUri =
      (typeof document !== 'undefined' && document.baseURI) ||
      (typeof window !== 'undefined' && window.location?.href) ||
      (typeof window !== 'undefined' && window.location?.origin) ||
      'https://localhost/';
    const blockedUrl = new URL(blockedURI, baseUri);
    const endpointUrl = new URL(endpoint, baseUri);
    return blockedUrl.origin === endpointUrl.origin && blockedUrl.pathname === endpointUrl.pathname;
  } catch {
    return blockedURI === endpoint;
  }
}

function canCoalesceDiagnosticEntry(
  lastEntry: QueuedDiagnosticEntry | undefined,
  inFlightEntryIds: ReadonlySet<number>,
  candidate: {
    buildVersion: string;
    clientSessionId: string;
    accountScope: string | null;
    category: DiagnosticCategory;
    level: DiagnosticLevel;
    code: string | undefined;
    message: string;
    runnerId: string | undefined;
    meta: Record<string, DiagnosticMetaValue> | undefined;
    ts: number;
  },
): boolean {
  if (!lastEntry || inFlightEntryIds.has(lastEntry.id)) return false;
  const last = lastEntry.event;
  if (
    lastEntry.buildVersion !== candidate.buildVersion ||
    lastEntry.clientSessionId !== candidate.clientSessionId ||
    lastEntry.accountScope !== candidate.accountScope ||
    last.category !== candidate.category ||
    last.level !== candidate.level ||
    last.code !== candidate.code ||
    last.message !== candidate.message ||
    last.runnerId !== candidate.runnerId
  ) {
    return false;
  }
  for (const key of DEDUPE_META_KEYS) {
    if (last.meta?.[key] !== candidate.meta?.[key]) return false;
  }
  const deltaMs = candidate.ts - last.ts;
  return deltaMs >= 0 && deltaMs <= DEDUPE_WINDOW_MS;
}

export class DiagnosticsReporter {
  private readonly endpoint: string;
  private readonly storage: Storage | null;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly getBuildVersion: () => string;
  private readonly getRoute: () => string;
  private readonly getLocale: () => string;
  private readonly getUserAgent: () => string;
  private readonly getOnline: () => boolean;

  private readonly clientSessionId = generateShortId();
  private readonly tabQueueKey: string;
  private readonly allocateEntryId = () => this.nextEntryId++;
  private enabled: boolean;
  private queue: QueuedDiagnosticEntry[] = [];
  private persistedEntryIds = new Set<number>();
  private inFlightEntryIds = new Set<number>();
  private currentAccountScope: string | null = null;
  private nextEntryId = 1;
  private queueGeneration = 0;
  private authProvider: DiagnosticsAuthProvider | null = null;
  private statusListeners = new Set<(status: DiagnosticsReporterStatus) => void>();
  private uploading = false;
  private lastUploadedAt: number | null = null;
  private lastBatchId: string | null = null;
  private lastError: string | null = null;
  private consecutiveFailures = 0;
  private nextAllowedFlushAt = 0;
  private serverRetryAfterDeadline = 0;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private globalCleanup: (() => void) | null = null;

  constructor(options: DiagnosticsReporterOptions = {}) {
    this.endpoint = options.endpoint ?? '/proxy/diagnostics';
    this.storage = options.storage !== undefined ? options.storage : getDefaultLocalStorage();
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.getBuildVersion = options.getBuildVersion ?? getCurrentBuildVersion;
    this.getRoute =
      options.getRoute ??
      (() => (typeof window !== 'undefined' ? window.location.pathname : '/'));
    this.getLocale =
      options.getLocale ??
      (() => (typeof navigator !== 'undefined' ? navigator.language || 'en' : 'en'));
    this.getUserAgent =
      options.getUserAgent ??
      (() => (typeof navigator !== 'undefined' ? navigator.userAgent || '' : ''));
    this.getOnline =
      options.getOnline ??
      (() => (typeof navigator !== 'undefined' ? navigator.onLine !== false : true));
    this.tabQueueKey = `${DIAGNOSTICS_QUEUE_PREFIX}${this.clientSessionId}`;

    this.enabled = readDiagnosticsReportingEnabled(this.storage);
    if (this.enabled) {
      this.queue = this.adoptOrphanedQueues();
      if (this.queue.length > 0) {
        this.persistQueue(false);
      }
    } else {
      clearAllPersistedDiagnosticQueues(this.storage);
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(next: boolean): void {
    this.applyEnabledState(Boolean(next), true);
  }

  private applyEnabledState(normalized: boolean, persist: boolean): void {
    if (this.enabled === normalized) return;
    this.enabled = normalized;
    if (persist) {
      writeDiagnosticsReportingEnabled(normalized, this.storage);
    }
    if (!normalized) {
      this.lastError = null;
      this.consecutiveFailures = 0;
      this.nextAllowedFlushAt = 0;
      this.serverRetryAfterDeadline = 0;
      this.clearPendingQueue();
      return;
    }
    this.ensurePeriodicTimer();
    this.emitStatus();
  }

  setAuthProvider(provider: DiagnosticsAuthProvider | null): void {
    this.authProvider = provider;
    if (provider && this.enabled && this.queue.length > 0) {
      this.scheduleFlush(ERROR_FLUSH_DEBOUNCE_MS);
    }
  }

  clearPendingQueue(): void {
    this.queue = [];
    this.persistedEntryIds.clear();
    this.inFlightEntryIds.clear();
    this.currentAccountScope = null;
    this.queueGeneration += 1;
    this.clearDebounceTimer();
    clearAllPersistedDiagnosticQueues(this.storage);
    this.emitStatus();
  }

  getStatus(): DiagnosticsReporterStatus {
    return {
      enabled: this.enabled,
      pendingCount: this.queue.length,
      uploading: this.uploading,
      lastUploadedAt: this.lastUploadedAt,
      lastBatchId: this.lastBatchId,
      lastError: this.lastError,
    };
  }

  subscribeStatus(listener: (status: DiagnosticsReporterStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  private emitStatus(): void {
    const snap = this.getStatus();
    for (const listener of [...this.statusListeners]) {
      try {
        listener(snap);
      } catch {
        continue;
      }
    }
  }

  record(input: DiagnosticEventInput): void {
    if (!this.enabled) return;
    this.reconcileAdoptedEntries();

    const ts = typeof input.ts === 'number' && Number.isFinite(input.ts) ? input.ts : this.now();
    const message = redactDiagnosticText(input.message, MAX_DIAGNOSTIC_MESSAGE_CHARS);
    if (!message) return;

    const stack = input.stack ? redactDiagnosticText(input.stack, MAX_DIAGNOSTIC_STACK_CHARS) : undefined;
    const code = sanitizeDiagnosticCode(input.code);
    const route = sanitizeDiagnosticRoute(input.route ?? this.getRoute());
    const runnerId = sanitizeDiagnosticRunnerId(input.runnerId);
    const meta = sanitizeDiagnosticMeta(input.meta);
    const currentBuild = this.getBuildVersion();

    const lastEntry = this.queue[this.queue.length - 1];
    if (
      lastEntry &&
      canCoalesceDiagnosticEntry(lastEntry, this.inFlightEntryIds, {
        buildVersion: currentBuild,
        clientSessionId: this.clientSessionId,
        accountScope: this.currentAccountScope,
        category: input.category,
        level: input.level,
        code,
        message,
        runnerId,
        meta,
        ts,
      })
    ) {
      const prevCount =
        typeof lastEntry.event.meta?.repeatCount === 'number' ? lastEntry.event.meta.repeatCount : 1;
      lastEntry.event.meta = { ...(lastEntry.event.meta ?? {}), repeatCount: prevCount + 1 };
      lastEntry.event.ts = ts;
      this.persistQueue(false);
      this.emitStatus();
      return;
    }

    const event: DiagnosticEvent = {
      ts,
      level: input.level,
      category: input.category,
      ...(code ? { code } : {}),
      message,
      ...(stack ? { stack } : {}),
      ...(route ? { route } : {}),
      ...(runnerId ? { runnerId } : {}),
      ...(meta ? { meta } : {}),
    };

    this.queue.push({
      id: this.allocateEntryId(),
      buildVersion: currentBuild,
      clientSessionId: this.clientSessionId,
      accountScope: this.currentAccountScope,
      event,
    });
    if (this.queue.length > MAX_MEMORY_QUEUE) {
      this.queue.splice(0, this.queue.length - MAX_MEMORY_QUEUE);
    }
    this.persistQueue(false);
    this.emitStatus();

    if (input.level === 'error' || this.queue.length >= 15) {
      this.scheduleFlush(ERROR_FLUSH_DEBOUNCE_MS);
    } else {
      this.ensurePeriodicTimer();
    }
  }

  async sendSnapshot(snapshot: {
    controller: ControllerStatus;
    syncDiag: SyncDiagnosticsState;
    onlineRunners: number;
    totalRunners: number;
  }): Promise<DiagnosticsUploadOutcome> {
    if (!this.enabled) {
      return { ok: false, stored: 0, error: 'Diagnostic reporting is disabled' };
    }

    this.record({
      level: 'info',
      category: 'manual-snapshot',
      code: 'MANUAL_SNAPSHOT',
      message: `Manual diagnostic snapshot (${snapshot.controller.status})`,
      meta: {
        controllerStatus: snapshot.controller.status,
        agentNetActive: snapshot.controller.agentNetActive,
        primaryEncrypted: snapshot.controller.primaryEncrypted,
        linkedDevices: snapshot.controller.linkedDeviceIds.length,
        onlineRunners: snapshot.onlineRunners,
        totalRunners: snapshot.totalRunners,
        syncRuns: snapshot.syncDiag.totalRuns,
        syncErrors: snapshot.syncDiag.errorCount,
        activeRunnerErrors: snapshot.syncDiag.lastRunnerErrors.length,
        hasThreadsError: Boolean(snapshot.syncDiag.lastThreadsError),
        issueKind: snapshot.controller.issue?.kind ?? null,
      },
    });

    return this.flush({ force: true });
  }

  private selectBoundedBatch(
    auth: DiagnosticsAuthContext,
    maxBytes = MAX_BATCH_BYTES,
  ): {
    entries: QueuedDiagnosticEntry[];
    bodyJson: string;
  } {
    const head = this.queue[0]!;
    const batchBuild = head.buildVersion;
    const batchSession = head.clientSessionId;

    const baseEnvelope: Omit<DiagnosticBatchPayload, 'events'> = {
      schemaVersion: 1,
      region: auth.region,
      clientSessionId: batchSession,
      buildVersion: batchBuild,
      userAgent: truncateDiagnosticText(this.getUserAgent(), 200),
      locale: truncateDiagnosticText(this.getLocale(), 32),
      online: this.getOnline(),
      sentAt: this.now(),
    };

    const selected: QueuedDiagnosticEntry[] = [];
    const selectedEvents: DiagnosticEvent[] = [];

    for (const entry of this.queue) {
      if (selected.length >= MAX_BATCH_EVENTS) break;
      if (entry.buildVersion !== batchBuild || entry.clientSessionId !== batchSession) break;

      const candidateEvents = [...selectedEvents, entry.event];
      const candidateJson = JSON.stringify({ ...baseEnvelope, events: candidateEvents });
      if (utf8ByteLength(candidateJson) <= maxBytes) {
        selected.push(entry);
        selectedEvents.push(entry.event);
      } else if (selected.length === 0) {
        const trimmedEvent: DiagnosticEvent = {
          ...entry.event,
          message: truncateDiagnosticText(entry.event.message, 300),
          ...(entry.event.stack ? { stack: truncateDiagnosticText(entry.event.stack, 400) } : {}),
        };
        selected.push(entry);
        selectedEvents.push(trimmedEvent);
        break;
      } else {
        break;
      }
    }

    return {
      entries: selected,
      bodyJson: JSON.stringify({ ...baseEnvelope, events: selectedEvents }),
    };
  }

  private checkFlushPrecondition(force: boolean): DiagnosticsUploadOutcome | null {
    if (!this.enabled) return { ok: false, stored: 0, error: 'Disabled' };
    if (this.queue.length === 0) return { ok: true, stored: 0 };
    if (this.uploading) return { ok: false, stored: 0, error: 'Upload already in flight' };
    const nowMs = this.now();
    if (nowMs < this.serverRetryAfterDeadline) return { ok: false, stored: 0, error: 'Rate limited' };
    if (!force && nowMs < this.nextAllowedFlushAt) return { ok: false, stored: 0, error: 'Backed off' };
    if (!this.getOnline()) return { ok: false, stored: 0, error: 'Offline' };
    if (!this.authProvider) return { ok: false, stored: 0, error: 'Auth unavailable' };
    return null;
  }

  private applyAuthScopeFilter(authScope: string | null): void {
    if (!authScope) return;
    this.currentAccountScope = authScope;
    const beforeCount = this.queue.length;
    this.queue = this.queue.filter(
      (entry) => entry.accountScope === null || entry.accountScope === authScope,
    );
    for (const entry of this.queue) {
      if (entry.accountScope === null) entry.accountScope = authScope;
    }
    if (this.queue.length !== beforeCount) {
      this.persistQueue(false);
    }
  }

  private async postBatchWithAuthRetry(
    auth: DiagnosticsAuthContext,
    authScope: string | null,
    captureGen: number,
    bodyJson: string,
    keepalive: boolean,
  ): Promise<Response> {
    const postBatch = (token: string) =>
      this.fetchImpl(this.endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        keepalive,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: bodyJson,
      });

    let res = await postBatch(auth.token);
    if (res.status === 401 && this.enabled && this.queueGeneration === captureGen && this.authProvider) {
      try {
        const refreshed = await this.authProvider({ forceRefresh: true });
        const sameScope =
          refreshed &&
          refreshed.token &&
          refreshed.token !== auth.token &&
          refreshed.region === auth.region &&
          (refreshed.accountScope ?? null) === authScope;
        if (sameScope && this.enabled && this.queueGeneration === captureGen) {
          res = await postBatch(refreshed.token);
        }
      } catch {
        return res;
      }
    }
    return res;
  }

  async flush(opts: { keepalive?: boolean; force?: boolean } = {}): Promise<DiagnosticsUploadOutcome> {
    const blocked = this.checkFlushPrecondition(Boolean(opts.force));
    if (blocked) return blocked;

    this.reconcileAdoptedEntries();
    if (this.queue.length === 0) {
      return { ok: true, stored: 0 };
    }

    this.uploading = true;
    this.clearDebounceTimer();
    this.emitStatus();
    let shouldScheduleFollowUp = false;

    try {
      let auth: DiagnosticsAuthContext | null = null;
      try {
        auth = await this.authProvider!();
      } catch (err) {
        const detail = err instanceof Error ? err.message : 'Auth error';
        this.recordFailure(redactDiagnosticText(detail, 120), 0);
        return { ok: false, stored: 0, error: detail };
      }
      if (!auth || !auth.token || !this.enabled || this.queue.length === 0) {
        return { ok: false, stored: 0, error: !this.enabled ? 'Disabled' : 'Not authenticated' };
      }

      const authScope = auth.accountScope ?? null;
      this.applyAuthScopeFilter(authScope);
      if (this.queue.length === 0) {
        return { ok: true, stored: 0 };
      }

      const captureGen = this.queueGeneration;
      const { entries: batchEntries, bodyJson } = this.selectBoundedBatch(auth);
      const sentIds = new Set(batchEntries.map((entry) => entry.id));
      for (const id of sentIds) this.inFlightEntryIds.add(id);

      const res = await this.postBatchWithAuthRetry(
        auth,
        authScope,
        captureGen,
        bodyJson,
        Boolean(opts.keepalive),
      );

      if (!res.ok) {
        const retryAfterMs = parseDiagnosticsRetryAfterMs(
          res.headers?.get?.('retry-after') ?? null,
          this.now(),
        );
        if (res.status === 413 && batchEntries.length === 1 && this.queueGeneration === captureGen) {
          this.queue = this.queue.filter((entry) => !sentIds.has(entry.id));
          this.persistQueue(false);
        }
        this.recordFailure(`HTTP ${res.status}`, retryAfterMs);
        return { ok: false, stored: 0, error: `HTTP ${res.status}` };
      }

      const data = (await res.json().catch(() => ({}))) as { batchId?: unknown; stored?: unknown };
      if (this.enabled && this.queueGeneration === captureGen) {
        this.queue = this.queue.filter((entry) => !sentIds.has(entry.id));
        this.persistQueue(false);
      }
      this.consecutiveFailures = 0;
      this.nextAllowedFlushAt = 0;
      this.serverRetryAfterDeadline = 0;
      this.lastUploadedAt = this.now();
      this.lastBatchId = typeof data.batchId === 'string' ? data.batchId : null;
      this.lastError = null;
      shouldScheduleFollowUp = this.enabled && this.queue.length > 0;
      const stored = typeof data.stored === 'number' ? data.stored : batchEntries.length;
      return { ok: true, stored, batchId: this.lastBatchId ?? undefined };
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'Network error';
      this.recordFailure(redactDiagnosticText(detail, 120), 0);
      return { ok: false, stored: 0, error: detail };
    } finally {
      this.inFlightEntryIds.clear();
      this.uploading = false;
      this.emitStatus();
      if (shouldScheduleFollowUp) {
        this.scheduleFlush(ERROR_FLUSH_DEBOUNCE_MS);
      }
    }
  }

  installGlobalListeners(): () => void {
    if (this.globalCleanup) return this.globalCleanup;
    if (typeof window === 'undefined') return () => {};

    const onError = (event: ErrorEvent) => {
      const extracted = event.error
        ? extractErrorMessageAndStack(event.error)
        : { message: event.message || 'Uncaught window error' };
      const loc =
        event.filename && event.lineno
          ? `${event.filename.replace(/^https?:\/\/[^/]+/, '')}:${event.lineno}:${event.colno || 0}`
          : undefined;
      this.record({
        level: 'error',
        category: 'runtime-error',
        code: extracted.code ?? 'WINDOW_ERROR',
        message: extracted.message,
        stack: extracted.stack,
        meta: loc ? { source: loc } : undefined,
      });
    };

    const onRejection = (event: PromiseRejectionEvent) => {
      const extracted = extractErrorMessageAndStack(event.reason);
      this.record({
        level: 'error',
        category: 'unhandled-rejection',
        code: extracted.code ?? 'UNHANDLED_REJECTION',
        message: extracted.message,
        stack: extracted.stack,
      });
    };

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        this.reconcileAdoptedEntries();
        if (this.queue.length === 0) return;
        this.persistQueue(false);
        void this.flush({ keepalive: true });
      }
    };

    const onPageHide = () => {
      this.reconcileAdoptedEntries();
      if (this.uploading) {
        if (this.queue.length > 0) this.persistQueue(false);
        return;
      }
      if (this.queue.length > 0) {
        this.persistQueue(true);
        this.queue = [];
        this.persistedEntryIds.clear();
        this.queueGeneration += 1;
        this.clearDebounceTimer();
        this.emitStatus();
      }
    };

    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted || !this.enabled) return;
      this.reclaimOwnOrphanedQueue();
    };

    const onOnline = () => {
      if (this.enabled && this.queue.length > 0) {
        const nowMs = this.now();
        this.nextAllowedFlushAt = Math.max(nowMs, this.serverRetryAfterDeadline);
        this.scheduleFlush(Math.max(1_000, this.nextAllowedFlushAt - nowMs));
      }
    };

    const onStorage = (event: StorageEvent) => {
      if (event.key !== DIAGNOSTICS_ENABLED_KEY) return;
      this.applyEnabledState(event.newValue === '1', false);
    };

    const onSecurityPolicyViolation = (event: SecurityPolicyViolationEvent) => {
      const directive =
        typeof event.effectiveDirective === 'string' && event.effectiveDirective
          ? event.effectiveDirective
          : typeof event.violatedDirective === 'string'
            ? event.violatedDirective
            : 'unknown';
      if (
        directive === 'connect-src' &&
        typeof event.blockedURI === 'string' &&
        event.blockedURI &&
        isSelfDiagnosticsCspViolation(this.endpoint, event.blockedURI)
      ) {
        return;
      }
      const disposition =
        typeof event.disposition === 'string' && event.disposition ? event.disposition : 'enforce';
      this.record({
        level: 'warn',
        category: 'runtime-error',
        code: 'CSP_VIOLATION',
        message: `CSP violation: ${directive}`,
        meta: { directive, disposition },
      });
    };

    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('online', onOnline);
    window.addEventListener('storage', onStorage);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
      document.addEventListener('securitypolicyviolation', onSecurityPolicyViolation);
    }

    this.ensurePeriodicTimer();

    this.globalCleanup = () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('storage', onStorage);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
        document.removeEventListener('securitypolicyviolation', onSecurityPolicyViolation);
      }
      this.clearDebounceTimer();
      this.clearPeriodicTimer();
      this.globalCleanup = null;
    };
    return this.globalCleanup;
  }

  dispose(): void {
    this.globalCleanup?.();
    this.clearDebounceTimer();
    this.clearPeriodicTimer();
  }

  reclaimOwnOrphanedQueue(): number {
    if (!this.storage || !this.enabled) return 0;
    const reclaimed = reclaimPersistedOwnQueue(this.storage, this.tabQueueKey, this.allocateEntryId);
    if (reclaimed.length === 0) return 0;
    this.queue = [...reclaimed, ...this.queue].slice(-MAX_MEMORY_QUEUE);
    this.persistQueue(false);
    this.emitStatus();
    if (this.queue.length > 0) {
      this.scheduleFlush(ERROR_FLUSH_DEBOUNCE_MS);
    }
    return reclaimed.length;
  }

  private recordFailure(message: string, retryAfterMs: number): void {
    this.consecutiveFailures += 1;
    const nowMs = this.now();
    const stepIdx = Math.min(this.consecutiveFailures - 1, BACKOFF_STEPS_MS.length - 1);
    const backoffDeadline = nowMs + BACKOFF_STEPS_MS[stepIdx]!;
    if (retryAfterMs > 0) {
      this.serverRetryAfterDeadline = Math.max(this.serverRetryAfterDeadline, nowMs + retryAfterMs);
    }
    this.nextAllowedFlushAt = Math.max(backoffDeadline, this.serverRetryAfterDeadline);
    this.lastError = message;
  }

  private scheduleFlush(delayMs: number): void {
    if (!this.enabled || this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.flush();
    }, delayMs);
  }

  private clearDebounceTimer(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private ensurePeriodicTimer(): void {
    if (this.periodicTimer || !this.enabled) return;
    this.periodicTimer = setInterval(() => {
      if (!this.enabled) return;
      this.reconcileAdoptedEntries();
      this.adoptPendingOrphanedQueues();
      if (this.queue.length === 0) return;
      this.persistQueue(false);
      void this.flush();
    }, PERIODIC_FLUSH_MS);
  }

  private clearPeriodicTimer(): void {
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
  }

  private adoptPendingOrphanedQueues(): number {
    if (!this.storage || !this.enabled) return 0;
    const adopted = this.adoptOrphanedQueues();
    if (adopted.length === 0) return 0;
    this.queue = [...adopted, ...this.queue].slice(-MAX_MEMORY_QUEUE);
    this.persistQueue(false);
    this.emitStatus();
    return adopted.length;
  }

  private reconcileAdoptedEntries(): void {
    if (!this.storage || this.persistedEntryIds.size === 0) return;
    if (hasPersistedTabQueue(this.storage, this.tabQueueKey) !== false) return;
    const transferred = this.persistedEntryIds;
    this.persistedEntryIds = new Set();
    const before = this.queue.length;
    this.queue = this.queue.filter((entry) => !transferred.has(entry.id));
    if (this.queue.length !== before) {
      this.queueGeneration += 1;
      this.emitStatus();
    }
  }

  private adoptOrphanedQueues(): QueuedDiagnosticEntry[] {
    if (!this.storage) return [];
    return adoptPersistedOrphanedQueues(
      this.storage,
      this.tabQueueKey,
      this.now(),
      MAX_MEMORY_QUEUE,
      this.allocateEntryId,
    );
  }

  private persistQueue(orphaned: boolean): void {
    if (!this.storage || !this.enabled) return;
    const persisted = writePersistedTabQueue(
      this.storage,
      this.tabQueueKey,
      this.queue,
      this.now(),
      orphaned,
    );
    if (persisted !== null) {
      this.persistedEntryIds = persisted;
    }
  }
}

export const diagnosticsReporter = getOrCreateShellSingleton(
  'diagnosticsReporter',
  () => new DiagnosticsReporter(),
);
