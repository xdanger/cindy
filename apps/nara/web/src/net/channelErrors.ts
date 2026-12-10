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

export function isUnsupportedChannelError(error: unknown): boolean {
  return UNSUPPORTED_CHANNEL_RE.test(extractErrorMessage(error));
}

export function isExplicitUnsupportedChannelError(error: unknown): boolean {
  const code = extractErrorCode(error) ?? '';
  return EXPLICIT_UNSUPPORTED_CHANNEL_RE.test(`${code} ${extractErrorMessage(error)}`);
}
