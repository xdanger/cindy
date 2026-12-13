import { useCallback, useEffect, useRef, useState } from 'react';
import {
  extractErrorCode,
  isDeviceMissingChannelError,
  isExplicitUnsupportedChannelError,
} from '../../net/channelErrors';

export const REMOTE_MEDIA_RETRY_MAX = 3;
export const REMOTE_MEDIA_RETRY_BASE_MS = 2_000;

const PERMANENT_MEDIA_ERROR_CODES: ReadonlySet<string> = new Set([
  'NOT_FOUND',
  'ENOENT',
  'MEDIA_SOURCE_MISSING',
  'REMOTE_FILE_NOT_REGULAR',
  'PERMISSION_DENIED',
  'FORBIDDEN',
  'UNAUTHORIZED',
  'CHANNEL_NOT_ALLOWED',
  'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
  'UNSUPPORTED_CAPABILITY',
  'REMOTE_UNSUPPORTED',
  'MEDIA_PREFLIGHT_UNSUPPORTED',
  'FILE_TOO_LARGE',
  'REMOTE_FILE_TOO_LARGE',
  'MEDIA_TOO_LARGE',
  'MEDIA_TOO_LARGE_FOR_BROWSER',
  'MEDIA_EXCEEDS_MAX_BYTES',
  'INVALID_MEDIA_KEY',
  'INVALID_MEDIA_HEADER',
  'MEDIA_RECIPIENT_MISMATCH',
  'INVALID_PRESIGN_URL',
  'SESSION_CHANGED',
  'ACCOUNT_SCOPE_CHANGED',
  'DEVICE_LINK_SCOPE_CHANGED',
]);

const PERMANENT_MEDIA_MESSAGE_RE =
  /Media URL cannot be fetched remotely|MEDIA_TOO_LARGE_FOR_BROWSER|MEDIA_EXCEEDS_MAX_BYTES|MEDIA_PREFLIGHT_UNSUPPORTED|MEDIA_SOURCE_MISSING|REMOTE_FILE_NOT_REGULAR|REMOTE_FILE_TOO_LARGE|REMOTE_UNSUPPORTED|PERMISSION_DENIED|FILE_TOO_LARGE|INVALID_MEDIA_KEY|INVALID_MEDIA_HEADER|MEDIA_RECIPIENT_MISMATCH|不支持的媒体 scheme|媒体文件不存在或不可读|已阻止远程取件|资源超出取件大小上限|资源基目录不存在或不可读|not registered|No handler/i;

export function isPermanentRemoteMediaError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === 'object') {
    const err = error as { name?: unknown; status?: unknown };
    if (err.name === 'AbortError') return true;
    if (
      typeof err.status === 'number' &&
      err.status >= 400 &&
      err.status < 500 &&
      err.status !== 408 &&
      err.status !== 429
    ) {
      return true;
    }
  }
  const code = extractErrorCode(error);
  if (code && PERMANENT_MEDIA_ERROR_CODES.has(code)) {
    return true;
  }
  if (isDeviceMissingChannelError(error) || isExplicitUnsupportedChannelError(error)) {
    return true;
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
          ? (error as { message: string }).message
          : '';
  return PERMANENT_MEDIA_MESSAGE_RE.test(message);
}

export function useRemoteMediaAutoRetry({
  targetKey,
  canRetry,
  errored,
  retryableError,
  onRetry,
}: {
  targetKey: string | null;
  canRetry: boolean;
  errored: boolean;
  retryableError: boolean;
  onRetry: () => void;
}): {
  resetRetryCount: () => void;
} {
  const [retryCount, setRetryCount] = useState(0);
  const onRetryRef = useRef(onRetry);
  onRetryRef.current = onRetry;

  useEffect(() => {
    setRetryCount(0);
  }, [targetKey]);

  const resetRetryCount = useCallback(() => {
    setRetryCount(0);
  }, []);

  useEffect(() => {
    if (!errored || !retryableError || !canRetry || retryCount >= REMOTE_MEDIA_RETRY_MAX) {
      return;
    }
    const timer = setTimeout(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      setRetryCount((count) => count + 1);
      onRetryRef.current();
    }, REMOTE_MEDIA_RETRY_BASE_MS * 2 ** retryCount);
    return () => clearTimeout(timer);
  }, [errored, retryableError, canRetry, retryCount, targetKey]);

  useEffect(() => {
    if (!errored || !retryableError || !canRetry || typeof window === 'undefined') {
      return;
    }
    const onReconnect = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      setRetryCount(0);
      onRetryRef.current();
    };
    window.addEventListener('focus', onReconnect);
    window.addEventListener('online', onReconnect);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onReconnect);
    }
    return () => {
      window.removeEventListener('focus', onReconnect);
      window.removeEventListener('online', onReconnect);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onReconnect);
      }
    };
  }, [errored, retryableError, canRetry, targetKey]);

  return { resetRetryCount };
}
