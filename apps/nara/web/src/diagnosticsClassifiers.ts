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

const ALLOWED_UPLOAD_DIAG_ERROR_CODES: ReadonlySet<string> = new Set([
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

const UPLOAD_UNAUTHORIZED_CODES = new Set([
  'UNAUTHORIZED',
  'FORBIDDEN',
  'ACCESS_REVOKED',
  'HTTP_401',
  'HTTP_403',
]);

const UPLOAD_RATE_LIMITED_CODES = new Set([
  'TOO_MANY_REQUESTS',
  'MEDIA_UPLOAD_BUSY',
  'OSS_PUT_RATE_LIMITED',
  'HTTP_429',
]);

const UPLOAD_TIMEOUT_CODES = new Set([
  'REQUEST_TIMEOUT',
  'AGENT_NET_REQUEST_TIMEOUT',
  'PRESIGN_TIMEOUT',
  'OSS_PUT_TIMEOUT',
  'HTTP_408',
  'HTTP_504',
]);

const UPLOAD_NETWORK_CODES = new Set([
  'AGENT_NET_NETWORK_ERROR',
  'PRESIGN_NETWORK_ERROR',
  'OSS_PUT_NETWORK_ERROR',
  'OSS_PUT_UPSTREAM_ERROR',
  'HTTP_502',
  'HTTP_503',
]);

function hasExplicitAuthFailureText(text: string): boolean {
  return (
    text.includes('access_revoked') ||
    text.includes('unauthorized') ||
    text.includes('forbidden') ||
    /\b(?:401|403)\b/.test(text)
  );
}

function hasLinkClosedText(text: string): boolean {
  return (
    text.includes('control link is closed') ||
    text.includes('control link closed') ||
    text.includes('reliable link stalled') ||
    text.includes('peer no longer supports reliable transport')
  );
}

function classifyWrappedErrorText(normalizedCode: string, text: string): string | null {
  if (!text) return null;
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
  if (normalizedCode === 'NOT_CONNECTED') {
    if (hasExplicitAuthFailureText(text) || text.includes('revoked')) {
      return 'SYNC_UNAUTHORIZED';
    }
    if (text.includes('relay rejected reliable link')) {
      if (text.includes('remote_disabled')) return 'SYNC_REMOTE_DISABLED';
      if (text.includes('device_offline')) return 'SYNC_OFFLINE';
    }
    if (hasLinkClosedText(text)) {
      return 'SYNC_LINK_CLOSED';
    }
  }
  return null;
}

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
  if (text.includes('link_not_open') || hasLinkClosedText(text)) {
    return 'SYNC_LINK_CLOSED';
  }
  if (text.includes('not connected') || text.includes('disconnect')) {
    return 'SYNC_NOT_CONNECTED';
  }
  if (text.includes('offline') || text.includes('device_link_unavailable')) {
    return 'SYNC_OFFLINE';
  }
  if (text.includes('channel_not_allowed') || text.includes('not allowed')) {
    return 'SYNC_CHANNEL_NOT_ALLOWED';
  }
  if (hasExplicitAuthFailureText(text)) return 'SYNC_UNAUTHORIZED';
  if (/\b429\b/.test(text) || text.includes('rate limit') || text.includes('rate_limited')) {
    return 'SYNC_RATE_LIMITED';
  }
  if (/\b(?:502|503|504)\b/.test(text) || text.includes('network')) {
    return 'SYNC_NETWORK_ERROR';
  }
  if (text.includes('decrypt') || text.includes('crypto') || text.includes('cipher')) {
    return 'SYNC_CRYPTO_ERROR';
  }
  return 'SYNC_FAILED';
}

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
  const status =
    typeof errObj?.status === 'number' && Number.isFinite(errObj.status) ? errObj.status : undefined;

  if (effectiveCode === 'MEDIA_QUOTA') return 'UPLOAD_MEDIA_QUOTA';
  if (effectiveCode === 'AGENT_NET_MEDIA_PEER_UNAVAILABLE') return 'UPLOAD_PEER_UNAVAILABLE';
  if (status === 413 || effectiveCode === 'MEDIA_TOO_LARGE' || effectiveCode === 'HTTP_413') {
    return 'UPLOAD_TOO_LARGE';
  }
  if (effectiveCode === 'OSS_PUT_REJECTED' || effectiveCode === 'INVALID_PRESIGN_URL') {
    return 'UPLOAD_STORAGE_REJECTED';
  }
  if (status === 401 || status === 403 || UPLOAD_UNAUTHORIZED_CODES.has(effectiveCode)) {
    return 'UPLOAD_UNAUTHORIZED';
  }
  if (status === 429 || UPLOAD_RATE_LIMITED_CODES.has(effectiveCode)) {
    return 'UPLOAD_RATE_LIMITED';
  }
  if (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    status === 408 ||
    status === 504 ||
    UPLOAD_TIMEOUT_CODES.has(effectiveCode)
  ) {
    return 'UPLOAD_TIMEOUT';
  }
  if (
    error instanceof TypeError ||
    status === 0 ||
    status === 502 ||
    status === 503 ||
    UPLOAD_NETWORK_CODES.has(effectiveCode)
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
