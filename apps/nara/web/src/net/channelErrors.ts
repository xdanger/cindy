const TRANSPORT_WRAPPER_RE =
  /^(?:\[IPC_ERROR\]\s+|Error invoking remote method '[^']+':\s*Error:\s*)/;
const MISSING_CHANNEL_MESSAGE_RE =
  /^(?:\[(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\]|(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\b|\[NOT_FOUND\] no local IPC handler\b)/;
const BARE_MISSING_IPC_HANDLER_RE = /^no local IPC handler\b/i;
const TRANSPORT_REFUSAL_RE =
  /\b(?:encrypted transport|untrusted transport|transport disabled|host policy)\b/i;
const ACCESS_REFUSAL_RE = /\b(?:audience_denied|caller is not allowed)\b/i;
const AGENT_NOT_REGISTERED_RE =
  /\bAgent\s+['"][^'"]+['"]\s+is\s+not\s+registered\b|\bagent_not_registered\b/i;
const UNSUPPORTED_CHANNEL_RE =
  /CHANNEL_NOT_ALLOWED|No handler|not supported|unsupported|not allowed|unknown channel/i;
const EXPLICIT_UNSUPPORTED_CHANNEL_RE =
  /\b((?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED|UNSUPPORTED|UNSUPPORTED_CAPABILITY|UNKNOWN_CHANNEL|INVALID_CHANNEL|INVALID_PARAMS|NOT_SUPPORTED|METHOD_NOT_FOUND|PERMISSION_DENIED|FORBIDDEN)\b|No handler|unknown channel|not allowed|not supported|unsupported|channel is not registered/i;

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

function readErrorKind(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const kind = (error as { error?: unknown }).error;
  return typeof kind === 'string' ? kind.trim() : '';
}

function isTransportOrAccessRefusal(
  error: unknown,
  code: string | undefined,
  message: string,
): boolean {
  if (TRANSPORT_REFUSAL_RE.test(message)) return true;
  return ACCESS_REFUSAL_RE.test(`${code ?? ''} ${readErrorKind(error)} ${message}`);
}

function stripTransportWrappers(message: string): string {
  let current = message.trim();
  while (true) {
    const next = current.replace(TRANSPORT_WRAPPER_RE, '').trimStart();
    if (next === current) return current;
    current = next;
  }
}

export function extractErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code !== 'string') return undefined;
  const trimmed = code.trim();
  return trimmed ? trimmed : undefined;
}

export function isTransportOrAccessRefusalError(error: unknown): boolean {
  const message = stripTransportWrappers(readErrorMessage(error));
  const code = extractErrorCode(error);
  return isTransportOrAccessRefusal(error, code, message);
}

export function isDeviceMissingChannelError(error: unknown): boolean {
  const message = stripTransportWrappers(readErrorMessage(error));
  const code = extractErrorCode(error);
  if (isTransportOrAccessRefusal(error, code, message)) {
    return false;
  }
  if (code === 'CHANNEL_NOT_ALLOWED' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') {
    return true;
  }
  if (code === 'NOT_FOUND' && BARE_MISSING_IPC_HANDLER_RE.test(message)) {
    return true;
  }
  return MISSING_CHANNEL_MESSAGE_RE.test(message);
}

export function isAgentNotRegisteredError(error: unknown): boolean {
  const code = extractErrorCode(error) ?? '';
  return AGENT_NOT_REGISTERED_RE.test(`${code} ${readErrorKind(error)} ${readErrorMessage(error)}`);
}

export function isUnsupportedChannelError(error: unknown): boolean {
  const message = readErrorMessage(error);
  const code = extractErrorCode(error);
  if (isTransportOrAccessRefusal(error, code, message)) return false;
  if (isDeviceMissingChannelError(error)) return true;
  if (code === 'UNSUPPORTED_CAPABILITY') return true;
  return UNSUPPORTED_CHANNEL_RE.test(message);
}

export function isExplicitUnsupportedChannelError(error: unknown): boolean {
  const message = readErrorMessage(error);
  const code = extractErrorCode(error);
  if (isTransportOrAccessRefusal(error, code, message)) return false;
  if (isDeviceMissingChannelError(error)) return true;
  return EXPLICIT_UNSUPPORTED_CHANNEL_RE.test(`${code ?? ''} ${message}`);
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
