const ANCHORED_MISSING_CHANNEL_RE =
  /^\[(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\]|^\[(?:IPC_ERROR\] \[)?NOT_FOUND\] no local IPC handler\b/;
const UNSUPPORTED_CHANNEL_RE =
  /CHANNEL_NOT_ALLOWED|No handler|not supported|unsupported|not allowed|unknown channel/i;
const EXPLICIT_UNSUPPORTED_CHANNEL_RE =
  /\b(CHANNEL_NOT_ALLOWED|UNSUPPORTED|UNSUPPORTED_CAPABILITY|UNKNOWN_CHANNEL|INVALID_CHANNEL|INVALID_PARAMS|NOT_SUPPORTED|METHOD_NOT_FOUND|PERMISSION_DENIED|FORBIDDEN)\b|unknown channel|not allowed|not supported|unsupported/i;

function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '');
}

export function extractErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code !== 'string') return undefined;
  const trimmed = code.trim();
  return trimmed ? trimmed : undefined;
}

export function isDeviceMissingChannelError(error: unknown): boolean {
  return ANCHORED_MISSING_CHANNEL_RE.test(error instanceof Error ? error.message : '');
}

export function isAgentNotRegisteredError(error: unknown): boolean {
  return /Agent '[^']+' is not registered/i.test(extractErrorMessage(error));
}

export function isUnsupportedChannelError(error: unknown): boolean {
  return UNSUPPORTED_CHANNEL_RE.test(extractErrorMessage(error));
}

export function isExplicitUnsupportedChannelError(error: unknown): boolean {
  const code = extractErrorCode(error) ?? '';
  return EXPLICIT_UNSUPPORTED_CHANNEL_RE.test(`${code} ${extractErrorMessage(error)}`);
}

const MISSING_IPC_HANDLER_RE = /\bno local IPC handler\b/i;
const OWNER_BOUNDARY_CHANGED_RE =
  /\b(?:account|owner|identity|scope|session\s+boundary)\s+(?:changed|pending)\b/i;
const MASKED_OWNER_NOT_FOUND_RE = /\b(?:session|resource|topic)\s+does\s+not\s+exist\b/i;
const HOST_SESSION_NOT_FOUND_RE = /^(?:\[(?:IPC_ERROR|NOT_FOUND)\]\s*)*session not found$/i;
const SESSION_NOT_FOUND_RE = /\[NOT_FOUND\]/;

export const AUTHORITATIVE_DEEP_LINK_MISSING_KEY = '__authoritative_missing__';

export type ThreadSessionLookupResult =
  | { readonly status: 'found'; readonly session: Record<string, unknown> }
  | { readonly status: 'deleted'; readonly session: Record<string, unknown> }
  | { readonly status: 'missing' }
  | { readonly status: 'unknown' };

function readErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (
    error &&
    typeof error === 'object' &&
    typeof (error as { message?: unknown }).message === 'string'
  ) {
    return (error as { message: string }).message;
  }
  return String(error ?? '');
}

export function isAuthoritativeSessionNotFoundError(error: unknown): boolean {
  const message = readErrorMessage(error);
  if (
    isDeviceMissingChannelError(error) ||
    UNSUPPORTED_CHANNEL_RE.test(message) ||
    MISSING_IPC_HANDLER_RE.test(message) ||
    OWNER_BOUNDARY_CHANGED_RE.test(message) ||
    MASKED_OWNER_NOT_FOUND_RE.test(message)
  ) {
    return false;
  }
  return (
    extractErrorCode(error) === 'NOT_FOUND' ||
    SESSION_NOT_FOUND_RE.test(message) ||
    HOST_SESSION_NOT_FOUND_RE.test(message.trim())
  );
}

export function classifyThreadSessionLookup(
  raw: unknown,
  expectedSessionId?: string,
): ThreadSessionLookupResult {
  if (raw === null) return { status: 'missing' };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const session = raw as Record<string, unknown>;
    if (
      expectedSessionId !== undefined &&
      typeof session.id === 'string' &&
      session.id !== expectedSessionId
    ) {
      return { status: 'unknown' };
    }
    if (session.status === 'deleted') {
      if (expectedSessionId !== undefined && session.id !== expectedSessionId) {
        return { status: 'unknown' };
      }
      return { status: 'deleted', session };
    }
    return { status: 'found', session };
  }
  return { status: 'unknown' };
}

export function isUnavailableSessionRecord(
  session: Record<string, unknown> | null | undefined,
): boolean {
  return !session || typeof session !== 'object' || session.status === 'deleted';
}

export function isAuthoritativelyUnavailableResponse(data: {
  session: Record<string, unknown> | null;
  sessionKnown?: boolean;
}): boolean {
  return (
    data.session?.status === 'deleted' ||
    (data.sessionKnown === true && isUnavailableSessionRecord(data.session))
  );
}
