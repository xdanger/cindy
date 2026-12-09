/**
 * Opt-in client-side web diagnostics collector, strict redactor, and batched uploader for Nara.
 *
 * Privacy & security invariants:
 * - Off by default; never sends any event unless explicitly enabled by the user AND authenticated.
 * - Disabling the toggle or signing out immediately purges all queued events (memory + localStorage).
 * - Deny-by-default event schema: only explicitly reviewed structured diagnostic sources, redacted
 *   messages/stacks, sanitized routes, and bounded scalar fields leave the browser — never free-form
 *   console logs, chat text, prompts, user-chosen device names, file contents, cookies, or credentials.
 * - Batches are bounded by exact encoded UTF-8 byte size (under the Worker's 32 KiB limit) and retain
 *   the original build version and client session provenance across reloads.
 * - All failures are silent and respect server Retry-After deadlines + exponential backoff.
 */

import { getCurrentBuildVersion } from './versionUpdate';
import { getOrCreateShellSingleton } from './shellHost';
import type { ControllerStatus } from './types';
import type { SyncDiagnosticsState } from './syncDiagnostics';

export const DIAGNOSTICS_ENABLED_KEY = 'nara_diagnostics_reporting_v1';
export const DIAGNOSTICS_QUEUE_PREFIX = 'nara_diagnostics_queue_v1:';
// Legacy single-key name purged on disable/clear for clean migration.
export const DIAGNOSTICS_LEGACY_QUEUE_KEY = 'nara_diagnostics_queue_v1';

const MAX_MEMORY_QUEUE = 100;
const MAX_PERSISTED_QUEUE = 40;
const MAX_PERSISTED_BYTES = 24 * 1024;
const MAX_BATCH_EVENTS = 50;
// Stay safely below Worker's 32 KiB body cap including JSON envelope overhead.
const MAX_BATCH_BYTES = 28 * 1024;
const MAX_MESSAGE_CHARS = 600;
const MAX_STACK_CHARS = 1800;
const MAX_CODE_CHARS = 64;
const MAX_META_KEYS = 12;
const MAX_META_STRING_CHARS = 160;
const DEDUPE_WINDOW_MS = 10_000;
const ERROR_FLUSH_DEBOUNCE_MS = 2_000;
const PERIODIC_FLUSH_MS = 30_000;
const STALE_TAB_QUEUE_MS = 60_000;
const BACKOFF_STEPS_MS = [15_000, 60_000, 300_000] as const;

export type DiagnosticLevel = 'info' | 'warn' | 'error';

export type DiagnosticCategory =
  | 'runtime-error'
  | 'unhandled-rejection'
  | 'react-error'
  | 'sync-error'
  | 'transport-issue'
  | 'media-error'
  | 'manual-snapshot';

export type DiagnosticMetaValue = string | number | boolean | null;

export interface DiagnosticEvent {
  ts: number;
  level: DiagnosticLevel;
  category: DiagnosticCategory;
  code?: string;
  message: string;
  stack?: string;
  route?: string;
  runnerId?: string;
  meta?: Record<string, DiagnosticMetaValue>;
}

export interface DiagnosticEventInput {
  ts?: number;
  level: DiagnosticLevel;
  category: DiagnosticCategory;
  code?: string;
  message: string;
  stack?: string;
  route?: string;
  runnerId?: string;
  meta?: Record<string, unknown>;
}

export interface DiagnosticBatchPayload {
  schemaVersion: 1;
  region: 'cn' | 'global';
  clientSessionId: string;
  buildVersion: string;
  userAgent: string;
  locale: string;
  online: boolean;
  sentAt: number;
  events: DiagnosticEvent[];
}

export interface DiagnosticsAuthContext {
  token: string;
  region: 'cn' | 'global';
  accountScope?: string | null;
}

export interface DiagnosticsReporterStatus {
  enabled: boolean;
  pendingCount: number;
  uploading: boolean;
  lastUploadedAt: number | null;
  lastBatchId: string | null;
  lastError: string | null;
}

export interface DiagnosticsUploadOutcome {
  ok: boolean;
  stored: number;
  batchId?: string;
  error?: string;
}

export interface DiagnosticsReporterOptions {
  endpoint?: string;
  storage?: Storage | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  getBuildVersion?: () => string;
  getRoute?: () => string;
  getLocale?: () => string;
  getUserAgent?: () => string;
  getOnline?: () => boolean;
}

interface QueuedDiagnosticEntry {
  id: number;
  buildVersion: string;
  clientSessionId: string;
  accountScope: string | null;
  event: DiagnosticEvent;
}

interface PersistedTabQueue {
  updatedAt: number;
  orphaned: boolean;
  entries: Array<{
    buildVersion: string;
    clientSessionId: string;
    accountScope?: string | null;
    event: DiagnosticEvent;
  }>;
}

const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

/**
 * Ordered text redaction rules (order is load-bearing; see `docs/dev-rules/log-upload-and-redaction.md` §2).
 */
const REDACTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // 1. Key + auth scheme through end of token/line
  [
    /\b(authorization|auth|token|access[_-]?token|refresh[_-]?token|secret|api[_-]?key)\s*[:=]\s*(?:Bearer|Basic|AgentNetGuest|AgentNet)\s+[^\r\n"',;}\]]+/gi,
    '$1=[REDACTED]',
  ],
  // 2a. Quoted object / JSON keys with sensitive names (including x-api-key, set-cookie, auth, etc.)
  [
    /(['"])([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|private[_-]?key|signing[_-]?key|authorization|cookie|credential|session[_-]?key|ws[_-]?ticket)[A-Za-z0-9_.-]*|auth)\1\s*:\s*(['"])(?:\\.|[^\\])*?\3/gi,
    '$1$2$1:$3[REDACTED]$3',
  ],
  // 2b. Escaped JSON keys with sensitive names (e.g. {\"access_token\":\"opaque_123\"})
  [
    /(\\+['"])([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|private[_-]?key|signing[_-]?key|authorization|cookie|credential|session[_-]?key|ws[_-]?ticket)[A-Za-z0-9_.-]*|auth)\1\s*:\s*\1(?:(?!\1).)*?\1/gi,
    '$1$2$1:$1[REDACTED]$1',
  ],
  // 3a. Bare sensitive keys with quoted values (e.g. token="...", access_token="opaque_123", session_key='...')
  [
    /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|private[_-]?key|signing[_-]?key|session[_-]?key|ws[_-]?ticket|authorization|cookie|credential)[A-Za-z0-9_.-]*|auth)\s*[:=]\s*(['"])(?:\\.|[^\\])*?\2/gi,
    '$1=$2[REDACTED]$2',
  ],
  // 3b. Bare key=value or key: value for sensitive names
  [
    /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|private[_-]?key|signing[_-]?key|session[_-]?key|ws[_-]?ticket|authorization|cookie|credential)[A-Za-z0-9_.-]*|auth)\s*[:=]\s*[^\s&"',;}\]]+/gi,
    '$1=[REDACTED]',
  ],
  // 4. Standalone auth headers / schemes
  [/\b(Bearer|AgentNetGuest|AgentNet)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 [REDACTED]'],
  // 5. JWTs (header.payload.signature)
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]'],
  // 6. Common provider API key prefixes
  [/\b(?:sk-[A-Za-z0-9_-]{12,}|pk_(?:live|test)_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g, '[REDACTED_KEY]'],
  // 7. URL query string sensitive parameters
  [
    /([?&](?:token|access_token|refresh_token|code|ws_ticket|key|api_key|sig|signature|auth|secret)=)[^&#\s]+/gi,
    '$1[REDACTED]',
  ],
  // 8. Email addresses
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]'],
  // 9. Local filesystem user home directories (macOS, Linux, Windows)
  [/(\/Users\/)[^/\s"'`]+/g, '$1[REDACTED]'],
  [/(\/home\/)[^/\s"'`]+/g, '$1[REDACTED]'],
  [/([A-Za-z]:\\Users\\)[^\\\s"'`]+/gi, '$1[REDACTED]'],
];

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function redactDiagnosticText(raw: string, maxChars = MAX_MESSAGE_CHARS): string {
  if (!raw) return '';
  let out = raw.replace(/\0/g, '');
  for (const [pattern, replacement] of REDACTION_RULES) {
    out = out.replace(pattern, replacement);
  }
  return truncate(out.trim(), maxChars);
}

/**
 * Strips query strings and hashes and replaces dynamic route identifiers with `:id`
 * so routes stay useful for triage without leaking session/thread/buddy identifiers.
 */
export function sanitizeDiagnosticRoute(rawPath: string): string {
  if (!rawPath) return '/';
  const pathOnly = rawPath.split(/[?#]/, 1)[0] ?? '/';
  const normalized = pathOnly
    .replace(/^\/threads\/[^/]+(\/.*)?$/i, (_m, rest: string | undefined) => `/threads/:id${rest ? '/:sub' : ''}`)
    .replace(/^\/t\/[^/]+(\/.*)?$/i, (_m, rest: string | undefined) => `/t/:id${rest ? '/:sub' : ''}`)
    .replace(/^\/buddy\/[^/]+(\/.*)?$/i, '/buddy/:id')
    .replace(/^\/buddies\/[^/]+(\/.*)?$/i, '/buddies/:id')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':uuid');
  return truncate(normalized || '/', 120);
}

const STRUCTURED_SYNC_ERROR_CODES: ReadonlyMap<string, string> = new Map([
  ['INVOKE_TIMEOUT', 'SYNC_TIMEOUT'],
  ['TIMEOUT', 'SYNC_TIMEOUT'],
  ['REQUEST_TIMEOUT', 'SYNC_TIMEOUT'],
  ['RPC_TIMEOUT', 'SYNC_TIMEOUT'],
  ['LEADER_TIMEOUT', 'SYNC_TIMEOUT'],
  ['AGENT_NET_REQUEST_TIMEOUT', 'SYNC_TIMEOUT'],
  ['ABORTED', 'SYNC_TIMEOUT'],
  ['BACKPRESSURE', 'SYNC_BACKPRESSURE'],
  ['PEER_RESET', 'SYNC_PEER_RESET'],
  ['LINK_NOT_OPEN', 'SYNC_LINK_CLOSED'],
  ['NOT_CONNECTED', 'SYNC_NOT_CONNECTED'],
  ['DEVICE_OFFLINE', 'SYNC_OFFLINE'],
  ['DEVICE_LINK_UNAVAILABLE', 'SYNC_OFFLINE'],
  ['AGENT_NET_UNAVAILABLE', 'SYNC_OFFLINE'],
  ['REMOTE_DISABLED', 'SYNC_REMOTE_DISABLED'],
  ['CHANNEL_NOT_ALLOWED', 'SYNC_CHANNEL_NOT_ALLOWED'],
  ['ACCESS_REVOKED', 'SYNC_UNAUTHORIZED'],
  ['UNAUTHORIZED', 'SYNC_UNAUTHORIZED'],
  ['FORBIDDEN', 'SYNC_UNAUTHORIZED'],
  ['HTTP_401', 'SYNC_UNAUTHORIZED'],
  ['HTTP_403', 'SYNC_UNAUTHORIZED'],
  ['RATE_LIMITED', 'SYNC_RATE_LIMITED'],
  ['HTTP_429', 'SYNC_RATE_LIMITED'],
  ['HTTP_502', 'SYNC_NETWORK_ERROR'],
  ['HTTP_503', 'SYNC_NETWORK_ERROR'],
  ['HTTP_504', 'SYNC_NETWORK_ERROR'],
  ['PAYLOAD_TOO_LARGE', 'SYNC_PROTOCOL_ERROR'],
  ['VERSION_MISMATCH', 'SYNC_PROTOCOL_ERROR'],
  ['BAD_REQUEST', 'SYNC_PROTOCOL_ERROR'],
]);

const RECOVERY_WRAPPER_ERROR_CODES: ReadonlySet<string> = new Set([
  'DEVICE_OFFLINE',
  'PEER_RESET',
  'LINK_NOT_OPEN',
]);

function hasExplicitAuthFailureText(text: string): boolean {
  return (
    text.includes('access_revoked') ||
    text.includes('unauthorized') ||
    text.includes('forbidden') ||
    /\b(?:401|403)\b/.test(text)
  );
}

function classifyWrappedErrorText(normalizedCode: string, text: string): string | null {
  if (!text) return null;
  // Agent-Net session disposal wraps auth loss, receive overload, and frame/protocol faults
  // in recovery-oriented codes (DEVICE_OFFLINE / PEER_RESET / LINK_NOT_OPEN); preserve the
  // explicit underlying cause so telemetry distinguishes them from lost connectivity.
  if (RECOVERY_WRAPPER_ERROR_CODES.has(normalizedCode)) {
    if (hasExplicitAuthFailureText(text)) return 'SYNC_UNAUTHORIZED';
    if (text.includes('agent_net_session_backlog')) return 'SYNC_BACKPRESSURE';
    if (
      text.includes('agent_net_session_frame_too_large') ||
      text.includes('agent_net_session_frame_invalid')
    ) {
      return 'SYNC_PROTOCOL_ERROR';
    }
  }
  // Device-Link `abandonReliablePending()` cancels sibling in-flight requests with
  // `NOT_CONNECTED` while carrying the peer/link rejection cause in the message.
  if (normalizedCode === 'NOT_CONNECTED') {
    if (hasExplicitAuthFailureText(text) || text.includes('revoked')) {
      return 'SYNC_UNAUTHORIZED';
    }
    if (text.includes('relay rejected reliable link')) {
      if (text.includes('remote_disabled')) return 'SYNC_REMOTE_DISABLED';
      if (text.includes('device_offline')) return 'SYNC_OFFLINE';
    }
    if (
      text.includes('control link closed') ||
      text.includes('control link is closed') ||
      text.includes('reliable link stalled') ||
      text.includes('peer no longer supports reliable transport')
    ) {
      return 'SYNC_LINK_CLOSED';
    }
  }
  return null;
}

/**
 * Classifies a raw sync/transport error (preferring its structured code when present)
 * into a bounded diagnostic code so arbitrary runner text or user-chosen device names
 * never leave the browser.
 */
export function classifySyncErrorCode(
  rawError: string | undefined,
  rawCode?: string | undefined,
): string {
  const text = (rawError ?? '').trim().toLowerCase();
  const normalizedCode = (rawCode ?? '').trim().toUpperCase();
  if (normalizedCode) {
    const wrapped = classifyWrappedErrorText(normalizedCode, text);
    if (wrapped) return wrapped;
    const mapped = STRUCTURED_SYNC_ERROR_CODES.get(normalizedCode);
    if (mapped) return mapped;
  }

  if (!text) return normalizedCode ? 'SYNC_FAILED' : 'SYNC_UNKNOWN';
  if (
    text.includes('expired before socket write') ||
    text.includes('backpressure') ||
    text.includes('agent_net_session_backlog')
  ) {
    return 'SYNC_BACKPRESSURE';
  }
  if (
    text.includes('agent_net_session_frame_too_large') ||
    text.includes('agent_net_session_frame_invalid') ||
    text.includes('payload_too_large') ||
    text.includes('version_mismatch')
  ) {
    return 'SYNC_PROTOCOL_ERROR';
  }
  if (
    text.includes('timeout') ||
    text.includes('timed out') ||
    text.includes('abort') ||
    text.includes('no invoke-result within') ||
    text.includes('no link-accept within')
  ) {
    return 'SYNC_TIMEOUT';
  }
  if (text.includes('peer_reset') || text.includes('peer reset')) return 'SYNC_PEER_RESET';
  if (text.includes('remote_disabled') || text.includes('remote control is disabled')) {
    return 'SYNC_REMOTE_DISABLED';
  }
  if (
    text.includes('link_not_open') ||
    text.includes('control link is closed') ||
    text.includes('control link closed') ||
    text.includes('reliable link stalled') ||
    text.includes('peer no longer supports reliable transport')
  ) {
    return 'SYNC_LINK_CLOSED';
  }
  if (text.includes('not connected') || text.includes('disconnect')) {
    return 'SYNC_NOT_CONNECTED';
  }
  if (text.includes('offline') || text.includes('device_link_unavailable')) {
    return 'SYNC_OFFLINE';
  }
  if (text.includes('channel_not_allowed') || text.includes('not allowed')) return 'SYNC_CHANNEL_NOT_ALLOWED';
  if (hasExplicitAuthFailureText(text)) {
    return 'SYNC_UNAUTHORIZED';
  }
  if (/\b429\b/.test(text) || text.includes('rate limit') || text.includes('rate_limited')) {
    return 'SYNC_RATE_LIMITED';
  }
  if (/\b(?:502|503|504)\b/.test(text) || text.includes('network')) {
    return 'SYNC_NETWORK_ERROR';
  }
  if (text.includes('decrypt') || text.includes('crypto') || text.includes('cipher')) return 'SYNC_CRYPTO_ERROR';
  return 'SYNC_FAILED';
}

const ALLOWED_UPLOAD_DIAG_ERROR_CODES = new Set([
  'MEDIA_QUOTA',
  'AGENT_NET_MEDIA_PEER_UNAVAILABLE',
  'AGENT_NET_REQUEST_TIMEOUT',
  'AGENT_NET_NETWORK_ERROR',
  'AGENT_NET_MEDIA_REQUEST_FAILED',
  'MEDIA_TOO_LARGE',
  'MEDIA_UPLOAD_BUSY',
  'TOO_MANY_REQUESTS',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'ACCESS_REVOKED',
  'REQUEST_TIMEOUT',
  'PRESIGN_TIMEOUT',
  'PRESIGN_NETWORK_ERROR',
  'OSS_PUT_TIMEOUT',
  'OSS_PUT_RATE_LIMITED',
  'OSS_PUT_UPSTREAM_ERROR',
  'OSS_PUT_REJECTED',
  'OSS_PUT_NETWORK_ERROR',
  'INVALID_PRESIGN_URL',
  'INVALID_UPLOAD_RESPONSE',
  'INVALID_UPLOAD_ENCODING',
  'LENGTH_REQUIRED',
  'INVALID_CONTENT_LENGTH',
  'INVALID_MEDIA_SIZE',
  'EMPTY_UPLOAD_BODY',
]);

export function sanitizeMediaUploadDiagnosticErrorCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toUpperCase();
  if (!normalized) return null;
  if (ALLOWED_UPLOAD_DIAG_ERROR_CODES.has(normalized) || /^HTTP_[1-5]\d{2}$/.test(normalized)) {
    return normalized;
  }
  return null;
}

export function classifyMediaUploadErrorCode(error: unknown): string {
  const errObj =
    typeof error === 'object' && error !== null
      ? (error as { name?: unknown; code?: unknown; status?: unknown; message?: unknown })
      : null;
  const code = typeof errObj?.code === 'string' ? errObj.code.trim().toUpperCase() : '';
  const messageCode =
    !code && typeof errObj?.message === 'string' && /^[A-Z0-9_]{3,64}$/.test(errObj.message.trim())
      ? errObj.message.trim()
      : '';
  const effectiveCode = code || messageCode;
  const name = typeof errObj?.name === 'string' ? errObj.name : '';
  const status = typeof errObj?.status === 'number' && Number.isFinite(errObj.status) ? errObj.status : undefined;

  if (effectiveCode === 'MEDIA_QUOTA') return 'UPLOAD_MEDIA_QUOTA';
  if (effectiveCode === 'AGENT_NET_MEDIA_PEER_UNAVAILABLE') return 'UPLOAD_PEER_UNAVAILABLE';
  if (status === 413 || effectiveCode === 'MEDIA_TOO_LARGE' || effectiveCode === 'HTTP_413') {
    return 'UPLOAD_TOO_LARGE';
  }
  if (effectiveCode === 'OSS_PUT_REJECTED' || effectiveCode === 'INVALID_PRESIGN_URL') {
    return 'UPLOAD_STORAGE_REJECTED';
  }
  if (
    status === 401 ||
    status === 403 ||
    effectiveCode === 'UNAUTHORIZED' ||
    effectiveCode === 'FORBIDDEN' ||
    effectiveCode === 'ACCESS_REVOKED' ||
    effectiveCode === 'HTTP_401' ||
    effectiveCode === 'HTTP_403'
  ) {
    return 'UPLOAD_UNAUTHORIZED';
  }
  if (
    status === 429 ||
    effectiveCode === 'TOO_MANY_REQUESTS' ||
    effectiveCode === 'MEDIA_UPLOAD_BUSY' ||
    effectiveCode === 'OSS_PUT_RATE_LIMITED' ||
    effectiveCode === 'HTTP_429'
  ) {
    return 'UPLOAD_RATE_LIMITED';
  }
  if (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    status === 408 ||
    status === 504 ||
    effectiveCode === 'REQUEST_TIMEOUT' ||
    effectiveCode === 'AGENT_NET_REQUEST_TIMEOUT' ||
    effectiveCode === 'PRESIGN_TIMEOUT' ||
    effectiveCode === 'OSS_PUT_TIMEOUT' ||
    effectiveCode === 'HTTP_408' ||
    effectiveCode === 'HTTP_504'
  ) {
    return 'UPLOAD_TIMEOUT';
  }
  if (
    error instanceof TypeError ||
    status === 0 ||
    status === 502 ||
    status === 503 ||
    effectiveCode === 'AGENT_NET_NETWORK_ERROR' ||
    effectiveCode === 'PRESIGN_NETWORK_ERROR' ||
    effectiveCode === 'OSS_PUT_NETWORK_ERROR' ||
    effectiveCode === 'OSS_PUT_UPSTREAM_ERROR' ||
    effectiveCode === 'HTTP_502' ||
    effectiveCode === 'HTTP_503'
  ) {
    return 'UPLOAD_NETWORK_ERROR';
  }
  return 'UPLOAD_FAILED';
}

export function bucketMediaSizeBytes(sizeBytes: number): string {
  if (!Number.isFinite(sizeBytes) || sizeBytes < 1024 * 1024) return '<1MB';
  if (sizeBytes < 10 * 1024 * 1024) return '1-10MB';
  if (sizeBytes < 50 * 1024 * 1024) return '10-50MB';
  if (sizeBytes < 100 * 1024 * 1024) return '50-100MB';
  return '>100MB';
}

function sanitizeCode(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/[^A-Za-z0-9_.:/-]/g, '_').slice(0, MAX_CODE_CHARS);
  return cleaned || undefined;
}

function sanitizeRunnerId(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  return cleaned || undefined;
}

function sanitizeMeta(raw: Record<string, unknown> | undefined): Record<string, DiagnosticMetaValue> | undefined {
  if (!raw) return undefined;
  const out: Record<string, DiagnosticMetaValue> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= MAX_META_KEYS) break;
    const safeKey = key.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40);
    if (!safeKey) continue;
    if (value === null || typeof value === 'boolean') {
      out[safeKey] = value;
      count += 1;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[safeKey] = value;
      count += 1;
    } else if (typeof value === 'string') {
      out[safeKey] = redactDiagnosticText(value, MAX_META_STRING_CHARS);
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function parseRetryAfterMs(headerValue: string | null, nowMs: number): number {
  if (!headerValue) return 0;
  const trimmed = headerValue.trim();
  if (!trimmed) return 0;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(seconds * 1000, 3_600_000);
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate) && parsedDate > nowMs) {
    return Math.min(parsedDate - nowMs, 3_600_000);
  }
  return 0;
}

function generateShortId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(8);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    // fallback below
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function getDefaultStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readDiagnosticsReportingEnabled(
  storage: Pick<Storage, 'getItem'> | null | undefined = getDefaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(DIAGNOSTICS_ENABLED_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeDiagnosticsReportingEnabled(
  enabled: boolean,
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null | undefined = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    if (enabled) storage.setItem(DIAGNOSTICS_ENABLED_KEY, '1');
    else storage.removeItem(DIAGNOSTICS_ENABLED_KEY);
  } catch {
    // Ignore storage quota errors
  }
}

export function extractErrorMessageAndStack(reason: unknown): { message: string; stack?: string; code?: string } {
  if (reason instanceof Error) {
    const maybeCode = (reason as { code?: unknown }).code;
    return {
      message: `${reason.name || 'Error'}: ${reason.message || '(no message)'}`,
      stack: reason.stack,
      code: typeof maybeCode === 'string' ? maybeCode : undefined,
    };
  }
  if (typeof reason === 'string') {
    return { message: reason };
  }
  if (reason && typeof reason === 'object') {
    const obj = reason as { message?: unknown; code?: unknown; name?: unknown };
    const code = typeof obj.code === 'string' ? obj.code : undefined;
    const msg = typeof obj.message === 'string' ? obj.message : String(reason);
    const name = typeof obj.name === 'string' ? `${obj.name}: ` : '';
    return { message: `${name}${msg}`, code };
  }
  return { message: String(reason ?? 'Unknown error') };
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
  private enabled: boolean;
  private queue: QueuedDiagnosticEntry[] = [];
  private persistedEntryIds = new Set<number>();
  private inFlightEntryIds = new Set<number>();
  private currentAccountScope: string | null = null;
  private nextEntryId = 1;
  private queueGeneration = 0;
  private authProvider: ((opts?: { forceRefresh?: boolean }) => Promise<DiagnosticsAuthContext | null>) | null = null;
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
    this.storage = options.storage !== undefined ? options.storage : getDefaultStorage();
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
      this.clearAllPersistedQueues();
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(next: boolean): void {
    const normalized = Boolean(next);
    if (this.enabled === normalized) return;
    this.enabled = normalized;
    writeDiagnosticsReportingEnabled(normalized, this.storage);
    if (!normalized) {
      this.clearPendingQueue();
      this.clearAllPersistedQueues();
      this.lastError = null;
      this.consecutiveFailures = 0;
      this.nextAllowedFlushAt = 0;
      this.serverRetryAfterDeadline = 0;
    } else {
      this.ensurePeriodicTimer();
    }
    this.emitStatus();
  }

  setAuthProvider(
    provider: ((opts?: { forceRefresh?: boolean }) => Promise<DiagnosticsAuthContext | null>) | null,
  ): void {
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
    // Purge all persisted queues (including orphaned queues from closed sibling tabs) so a
    // subsequent account signing into the same browser can never adopt or upload prior data.
    this.clearAllPersistedQueues();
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
        // isolate subscriber errors
      }
    }
  }

  record(input: DiagnosticEventInput): void {
    if (!this.enabled) return;
    // Reconcile transferred ownership before modifying or persisting so a resumed tab never
    // resurrects entries already adopted by another tab.
    this.reconcileAdoptedEntries();

    const ts = typeof input.ts === 'number' && Number.isFinite(input.ts) ? input.ts : this.now();
    const message = redactDiagnosticText(input.message, MAX_MESSAGE_CHARS);
    if (!message) return;

    const stack = input.stack ? redactDiagnosticText(input.stack, MAX_STACK_CHARS) : undefined;
    const code = sanitizeCode(input.code);
    const route = sanitizeDiagnosticRoute(input.route ?? this.getRoute());
    const runnerId = sanitizeRunnerId(input.runnerId);
    const meta = sanitizeMeta(input.meta);
    const currentBuild = this.getBuildVersion();

    // Coalesce burst duplicates within DEDUPE_WINDOW_MS (same provenance + signature),
    // but NEVER mutate an entry whose payload is currently in flight.
    const lastEntry = this.queue[this.queue.length - 1];
    const last = lastEntry?.event;
    if (
      lastEntry &&
      last &&
      !this.inFlightEntryIds.has(lastEntry.id) &&
      lastEntry.buildVersion === currentBuild &&
      lastEntry.clientSessionId === this.clientSessionId &&
      lastEntry.accountScope === this.currentAccountScope &&
      last.category === input.category &&
      last.level === input.level &&
      last.code === code &&
      last.message === message &&
      last.runnerId === runnerId &&
      last.meta?.tabRole === meta?.tabRole &&
      last.meta?.leaderBuildVersion === meta?.leaderBuildVersion &&
      last.meta?.service === meta?.service &&
      last.meta?.code === meta?.code &&
      last.meta?.disposition === meta?.disposition &&
      last.meta?.region === meta?.region &&
      last.meta?.action === meta?.action &&
      last.meta?.wasOpen === meta?.wasOpen &&
      last.meta?.issueDetail === meta?.issueDetail &&
      ts - last.ts >= 0 &&
      ts - last.ts <= DEDUPE_WINDOW_MS
    ) {
      const prevCount = typeof last.meta?.repeatCount === 'number' ? last.meta.repeatCount : 1;
      last.meta = { ...(last.meta ?? {}), repeatCount: prevCount + 1 };
      last.ts = ts;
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
      id: this.nextEntryId++,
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

  /**
   * Sends a strictly structured status snapshot (counters and issue enum only; never free-form log text).
   */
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

  private selectBoundedBatch(auth: DiagnosticsAuthContext, maxBytes = MAX_BATCH_BYTES): {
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
      userAgent: truncate(this.getUserAgent(), 200),
      locale: truncate(this.getLocale(), 32),
      online: this.getOnline(),
      sentAt: this.now(),
    };

    const selected: QueuedDiagnosticEntry[] = [];
    const selectedEvents: DiagnosticEvent[] = [];

    for (const entry of this.queue) {
      if (selected.length >= MAX_BATCH_EVENTS) break;
      // Keep each batch homogeneous in (buildVersion, clientSessionId) provenance.
      if (entry.buildVersion !== batchBuild || entry.clientSessionId !== batchSession) break;

      const candidateEvents = [...selectedEvents, entry.event];
      const candidateJson = JSON.stringify({ ...baseEnvelope, events: candidateEvents });
      if (utf8ByteLength(candidateJson) <= maxBytes) {
        selected.push(entry);
        selectedEvents.push(entry.event);
      } else if (selected.length === 0) {
        // Guarantee forward progress even if a single event is unexpectedly huge.
        const trimmedEvent: DiagnosticEvent = {
          ...entry.event,
          message: truncate(entry.event.message, 300),
          ...(entry.event.stack ? { stack: truncate(entry.event.stack, 400) } : {}),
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

  async flush(opts: { keepalive?: boolean; force?: boolean } = {}): Promise<DiagnosticsUploadOutcome> {
    if (!this.enabled) {
      return { ok: false, stored: 0, error: 'Disabled' };
    }
    if (this.queue.length === 0) {
      return { ok: true, stored: 0 };
    }
    if (this.uploading) {
      return { ok: false, stored: 0, error: 'Upload already in flight' };
    }
    const nowMs = this.now();
    // Always enforce server-mandated Retry-After deadlines, even for forced/manual uploads.
    if (nowMs < this.serverRetryAfterDeadline) {
      return { ok: false, stored: 0, error: 'Rate limited' };
    }
    if (!opts.force && nowMs < this.nextAllowedFlushAt) {
      return { ok: false, stored: 0, error: 'Backed off' };
    }
    if (!this.getOnline()) {
      return { ok: false, stored: 0, error: 'Offline' };
    }
    if (!this.authProvider) {
      return { ok: false, stored: 0, error: 'Auth unavailable' };
    }

    // If this tab previously persisted entries and another tab adopted & removed our key while we
    // were suspended, drop only those transferred entries (never dropping unpersisted in-memory events).
    this.reconcileAdoptedEntries();
    if (this.queue.length === 0) {
      return { ok: true, stored: 0 };
    }

    // Reserve the upload slot BEFORE awaiting auth so concurrent flush calls cannot duplicate POSTs.
    this.uploading = true;
    this.clearDebounceTimer();
    this.emitStatus();
    let shouldScheduleFollowUp = false;

    try {
      let auth: DiagnosticsAuthContext | null = null;
      try {
        auth = await this.authProvider();
      } catch (err) {
        const detail = err instanceof Error ? err.message : 'Auth error';
        this.recordFailure(redactDiagnosticText(detail, 120), 0);
        return { ok: false, stored: 0, error: detail };
      }
      if (!auth || !auth.token || !this.enabled || this.queue.length === 0) {
        return { ok: false, stored: 0, error: !this.enabled ? 'Disabled' : 'Not authenticated' };
      }

      const authScope = auth.accountScope ?? null;
      if (authScope) {
        this.currentAccountScope = authScope;
        // Drop any adopted/queued entries belonging to a different account scope.
        const beforeCount = this.queue.length;
        this.queue = this.queue.filter((entry) => entry.accountScope === null || entry.accountScope === authScope);
        for (const entry of this.queue) {
          if (entry.accountScope === null) entry.accountScope = authScope;
        }
        if (this.queue.length !== beforeCount) {
          this.persistQueue(false);
        }
        if (this.queue.length === 0) {
          return { ok: true, stored: 0 };
        }
      }

      const captureGen = this.queueGeneration;
      const { entries: batchEntries, bodyJson } = this.selectBoundedBatch(auth);
      const sentIds = new Set(batchEntries.map((e) => e.id));
      for (const id of sentIds) this.inFlightEntryIds.add(id);

      const postBatch = (token: string) =>
        this.fetchImpl(this.endpoint, {
          method: 'POST',
          credentials: 'same-origin',
          keepalive: Boolean(opts.keepalive),
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: bodyJson,
        });

      let res = await postBatch(auth.token);

      // Bounded one-time token refresh retry on 401 while preserving region and account scope.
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
          // Fall through to standard 401 failure handling with backoff.
        }
      }

      if (!res.ok) {
        const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after') ?? null, this.now());
        if (res.status === 413 && batchEntries.length === 1 && this.queueGeneration === captureGen) {
          // Single event rejected as too large by server: drop it so it never blocks subsequent reports.
          this.queue = this.queue.filter((entry) => !sentIds.has(entry.id));
          this.persistQueue(false);
        }
        this.recordFailure(`HTTP ${res.status}`, retryAfterMs);
        return { ok: false, stored: 0, error: `HTTP ${res.status}` };
      }

      const data = (await res.json().catch(() => ({}))) as { batchId?: unknown; stored?: unknown };
      // Remove only the exact acknowledged event IDs from the same queue generation.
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
      // Transfer queue ownership exclusively to the next tab (avoiding a racing keepalive upload
      // against reload adoption that would duplicate the same batch in R2).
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
        // Respect server-mandated Retry-After deadlines even across reconnects.
        const nowMs = this.now();
        this.nextAllowedFlushAt = Math.max(nowMs, this.serverRetryAfterDeadline);
        const delayMs = Math.max(1_000, this.nextAllowedFlushAt - nowMs);
        this.scheduleFlush(delayMs);
      }
    };

    const onStorage = (event: StorageEvent) => {
      if (event.key !== DIAGNOSTICS_ENABLED_KEY) return;
      const next = event.newValue === '1';
      if (next !== this.enabled) {
        this.enabled = next;
        if (!next) {
          this.clearPendingQueue();
          this.clearAllPersistedQueues();
          this.lastError = null;
          this.consecutiveFailures = 0;
          this.nextAllowedFlushAt = 0;
          this.serverRetryAfterDeadline = 0;
        } else {
          this.ensurePeriodicTimer();
        }
        this.emitStatus();
      }
    };

    const onSecurityPolicyViolation = (event: SecurityPolicyViolationEvent) => {
      const directive =
        typeof event.effectiveDirective === 'string' && event.effectiveDirective
          ? event.effectiveDirective
          : typeof event.violatedDirective === 'string'
            ? event.violatedDirective
            : 'unknown';
      if (directive === 'connect-src' && typeof event.blockedURI === 'string' && event.blockedURI) {
        try {
          const baseUri =
            (typeof document !== 'undefined' && document.baseURI) ||
            (typeof window !== 'undefined' && window.location?.href) ||
            (typeof window !== 'undefined' && window.location?.origin) ||
            'https://localhost/';
          const blockedUrl = new URL(event.blockedURI, baseUri);
          const endpointUrl = new URL(this.endpoint, baseUri);
          if (blockedUrl.origin === endpointUrl.origin && blockedUrl.pathname === endpointUrl.pathname) {
            return;
          }
        } catch {
          if (event.blockedURI === this.endpoint) return;
        }
      }
      const disposition =
        typeof event.disposition === 'string' && event.disposition ? event.disposition : 'enforce';
      this.record({
        level: 'warn',
        category: 'runtime-error',
        code: 'CSP_VIOLATION',
        message: `CSP violation: ${directive}`,
        meta: {
          directive,
          disposition,
        },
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
      // Check ownership BEFORE refreshing our heartbeat so a resumed tab never resurrects an adopted queue.
      this.reconcileAdoptedEntries();
      // Also adopt any orphaned or lease-expired queues left behind by departed tabs.
      this.adoptPendingOrphanedQueues();
      if (this.queue.length === 0) return;
      this.persistQueue(false);
      void this.flush();
    }, PERIODIC_FLUSH_MS);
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
    let existing: string | null = null;
    try {
      existing = this.storage.getItem(this.tabQueueKey);
    } catch {
      return;
    }
    if (existing !== null) return;
    const transferred = this.persistedEntryIds;
    this.persistedEntryIds = new Set();
    const before = this.queue.length;
    this.queue = this.queue.filter((entry) => !transferred.has(entry.id));
    if (this.queue.length !== before) {
      this.queueGeneration += 1;
      this.emitStatus();
    }
  }

  /**
   * Reclaims our own persisted queue after a BFCache `pageshow` restore if no sibling tab
   * adopted and removed it while the page was frozen.
   */
  reclaimOwnOrphanedQueue(): number {
    if (!this.storage || !this.enabled) return 0;
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(this.tabQueueKey);
    } catch {
      return 0;
    }
    if (!raw) return 0;
    let parsed: Partial<PersistedTabQueue> | null = null;
    try {
      parsed = JSON.parse(raw) as Partial<PersistedTabQueue> | null;
    } catch {
      return 0;
    }
    if (!parsed || !parsed.orphaned || !Array.isArray(parsed.entries) || parsed.entries.length === 0) {
      return 0;
    }

    const reclaimed: QueuedDiagnosticEntry[] = [];
    for (const item of parsed.entries) {
      if (
        item &&
        typeof item === 'object' &&
        typeof item.buildVersion === 'string' &&
        typeof item.clientSessionId === 'string' &&
        isValidStoredEvent(item.event)
      ) {
        reclaimed.push({
          id: this.nextEntryId++,
          buildVersion: item.buildVersion,
          clientSessionId: item.clientSessionId,
          accountScope: typeof item.accountScope === 'string' ? item.accountScope : null,
          event: item.event,
        });
      }
    }
    if (reclaimed.length === 0) return 0;

    this.queue = [...reclaimed, ...this.queue].slice(-MAX_MEMORY_QUEUE);
    this.persistQueue(false);
    this.emitStatus();
    if (this.queue.length > 0) {
      this.scheduleFlush(ERROR_FLUSH_DEBOUNCE_MS);
    }
    return reclaimed.length;
  }

  private clearPeriodicTimer(): void {
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
  }

  /**
   * Adopts persisted queues left behind by closed (`orphaned: true`) or stale tabs,
   * immediately deleting each adopted key so sibling live tabs never duplicate uploads.
   */
  private adoptOrphanedQueues(): QueuedDiagnosticEntry[] {
    if (!this.storage) return [];
    const adopted: QueuedDiagnosticEntry[] = [];
    const nowMs = this.now();

    try {
      // Also clean up any legacy single-key queue without cross-tab duplication.
      const keysToInspect: string[] = [];
      for (let i = 0; i < this.storage.length; i += 1) {
        const k = this.storage.key(i);
        if (k && (k.startsWith(DIAGNOSTICS_QUEUE_PREFIX) || k === DIAGNOSTICS_LEGACY_QUEUE_KEY)) {
          if (k !== this.tabQueueKey) keysToInspect.push(k);
        }
      }

      for (const key of keysToInspect) {
        const raw = this.storage.getItem(key);
        if (!raw) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          this.storage.removeItem(key);
          continue;
        }

        if (key === DIAGNOSTICS_LEGACY_QUEUE_KEY && Array.isArray(parsed)) {
          this.storage.removeItem(key);
          for (const item of parsed.slice(-MAX_PERSISTED_QUEUE)) {
            if (isValidStoredEvent(item)) {
              adopted.push({
                id: this.nextEntryId++,
                buildVersion: 'unknown',
                clientSessionId: 'legacy',
                accountScope: null,
                event: item,
              });
            }
          }
          continue;
        }

        const record = parsed as Partial<PersistedTabQueue> | null;
        if (!record || !Array.isArray(record.entries)) {
          this.storage.removeItem(key);
          continue;
        }
        const updatedAt = typeof record.updatedAt === 'number' ? record.updatedAt : 0;
        const isClaimable = Boolean(record.orphaned) || nowMs - updatedAt > STALE_TAB_QUEUE_MS;
        if (!isClaimable) continue;

        // Claim exclusively by removing the old tab's key before copying entries.
        this.storage.removeItem(key);
        for (const item of record.entries) {
          if (
            item &&
            typeof item === 'object' &&
            typeof item.buildVersion === 'string' &&
            typeof item.clientSessionId === 'string' &&
            isValidStoredEvent(item.event)
          ) {
            adopted.push({
              id: this.nextEntryId++,
              buildVersion: item.buildVersion,
              clientSessionId: item.clientSessionId,
              accountScope: typeof item.accountScope === 'string' ? item.accountScope : null,
              event: item.event,
            });
          }
        }
      }
    } catch {
      return adopted;
    }

    return adopted.slice(-MAX_MEMORY_QUEUE);
  }

  private persistQueue(orphaned: boolean): void {
    if (!this.storage || !this.enabled) return;
    try {
      const candidateEntries = this.queue.slice(-MAX_PERSISTED_QUEUE);
      if (candidateEntries.length === 0) {
        this.storage.removeItem(this.tabQueueKey);
        this.persistedEntryIds.clear();
        return;
      }
      const makeRecord = (entries: QueuedDiagnosticEntry[]): PersistedTabQueue => ({
        updatedAt: this.now(),
        orphaned,
        entries: entries.map((entry) => ({
          buildVersion: entry.buildVersion,
          clientSessionId: entry.clientSessionId,
          accountScope: entry.accountScope,
          event: entry.event,
        })),
      });
      let serialized = JSON.stringify(makeRecord(candidateEntries));
      while (utf8ByteLength(serialized) > MAX_PERSISTED_BYTES && candidateEntries.length > 1) {
        candidateEntries.shift();
        serialized = JSON.stringify(makeRecord(candidateEntries));
      }
      this.storage.setItem(this.tabQueueKey, serialized);
      this.persistedEntryIds = new Set(candidateEntries.map((entry) => entry.id));
    } catch {
      // Ignore storage quota errors without falsely marking unpersisted entries as persisted.
    }
  }

  private clearAllPersistedQueues(): void {
    if (!this.storage) return;
    try {
      const toRemove: string[] = [];
      for (let i = 0; i < this.storage.length; i += 1) {
        const k = this.storage.key(i);
        if (k && (k.startsWith(DIAGNOSTICS_QUEUE_PREFIX) || k === DIAGNOSTICS_LEGACY_QUEUE_KEY)) {
          toRemove.push(k);
        }
      }
      for (const k of toRemove) {
        this.storage.removeItem(k);
      }
    } catch {
      // Ignore storage errors
    }
  }
}

function isValidStoredEvent(value: unknown): value is DiagnosticEvent {
  if (!value || typeof value !== 'object') return false;
  const ev = value as DiagnosticEvent;
  return (
    typeof ev.ts === 'number' &&
    typeof ev.message === 'string' &&
    typeof ev.category === 'string' &&
    (ev.level === 'info' || ev.level === 'warn' || ev.level === 'error')
  );
}

export const diagnosticsReporter = getOrCreateShellSingleton(
  'diagnosticsReporter',
  () => new DiagnosticsReporter(),
);
