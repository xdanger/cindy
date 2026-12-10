import { isRecord } from './record';

export const MAX_DIAGNOSTIC_MESSAGE_CHARS = 600;
export const MAX_DIAGNOSTIC_STACK_CHARS = 1800;
const MAX_CODE_CHARS = 64;
const MAX_META_KEYS = 12;
const MAX_META_STRING_CHARS = 160;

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

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

const REDACTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /\b(authorization|auth|token|access[_-]?token|refresh[_-]?token|secret|api[_-]?key)\s*[:=]\s*(?:Bearer|Basic|AgentNetGuest|AgentNet)\s+[^\r\n"',;}\]]+/gi,
    '$1=[REDACTED]',
  ],
  [
    /(['"])([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|private[_-]?key|signing[_-]?key|authorization|cookie|credential|session[_-]?key|ws[_-]?ticket)[A-Za-z0-9_.-]*|auth)\1\s*:\s*(['"])(?:\\.|[^\\])*?\3/gi,
    '$1$2$1:$3[REDACTED]$3',
  ],
  [
    /(\\+['"])([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|private[_-]?key|signing[_-]?key|authorization|cookie|credential|session[_-]?key|ws[_-]?ticket)[A-Za-z0-9_.-]*|auth)\1\s*:\s*\1(?:(?!\1).)*?\1/gi,
    '$1$2$1:$1[REDACTED]$1',
  ],
  [
    /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|private[_-]?key|signing[_-]?key|session[_-]?key|ws[_-]?ticket|authorization|cookie|credential)[A-Za-z0-9_.-]*|auth)\s*[:=]\s*(['"])(?:\\.|[^\\])*?\2/gi,
    '$1=$2[REDACTED]$2',
  ],
  [
    /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|private[_-]?key|signing[_-]?key|session[_-]?key|ws[_-]?ticket|authorization|cookie|credential)[A-Za-z0-9_.-]*|auth)\s*[:=]\s*[^\s&"',;}\]]+/gi,
    '$1=[REDACTED]',
  ],
  [/\b(Bearer|AgentNetGuest|AgentNet)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 [REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]'],
  [
    /\b(?:sk-[A-Za-z0-9_-]{12,}|pk_(?:live|test)_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g,
    '[REDACTED_KEY]',
  ],
  [
    /([?&](?:token|access_token|refresh_token|code|ws_ticket|key|api_key|sig|signature|auth|secret)=)[^&#\s]+/gi,
    '$1[REDACTED]',
  ],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]'],
  [/(\/Users\/)[^/\s"'`]+/g, '$1[REDACTED]'],
  [/(\/home\/)[^/\s"'`]+/g, '$1[REDACTED]'],
  [/([A-Za-z]:\\Users\\)[^\\\s"'`]+/gi, '$1[REDACTED]'],
];

export function truncateDiagnosticText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function redactDiagnosticText(raw: string, maxChars = MAX_DIAGNOSTIC_MESSAGE_CHARS): string {
  if (!raw) return '';
  let out = raw.replace(/\0/g, '');
  for (const [pattern, replacement] of REDACTION_RULES) {
    out = out.replace(pattern, replacement);
  }
  return truncateDiagnosticText(out.trim(), maxChars);
}

export function sanitizeDiagnosticRoute(rawPath: string): string {
  if (!rawPath) return '/';
  const pathOnly = rawPath.split(/[?#]/, 1)[0] ?? '/';
  const normalized = pathOnly
    .replace(/^\/threads\/[^/]+(\/.*)?$/i, (_m, rest: string | undefined) => `/threads/:id${rest ? '/:sub' : ''}`)
    .replace(/^\/t\/[^/]+(\/.*)?$/i, (_m, rest: string | undefined) => `/t/:id${rest ? '/:sub' : ''}`)
    .replace(/^\/buddy\/[^/]+(\/.*)?$/i, '/buddy/:id')
    .replace(/^\/buddies\/[^/]+(\/.*)?$/i, '/buddies/:id')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':uuid');
  return truncateDiagnosticText(normalized || '/', 120);
}

export function sanitizeDiagnosticCode(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/[^A-Za-z0-9_.:/-]/g, '_').slice(0, MAX_CODE_CHARS);
  return cleaned || undefined;
}

export function sanitizeDiagnosticRunnerId(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  return cleaned || undefined;
}

export function sanitizeDiagnosticMeta(
  raw: Record<string, unknown> | undefined,
): Record<string, DiagnosticMetaValue> | undefined {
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

export function extractErrorMessageAndStack(reason: unknown): {
  message: string;
  stack?: string;
  code?: string;
} {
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

export function isValidStoredDiagnosticEvent(value: unknown): value is DiagnosticEvent {
  if (!isRecord(value)) return false;
  return (
    typeof value.ts === 'number' &&
    typeof value.message === 'string' &&
    typeof value.category === 'string' &&
    (value.level === 'info' || value.level === 'warn' || value.level === 'error')
  );
}
