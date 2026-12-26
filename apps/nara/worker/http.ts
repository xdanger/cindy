export const TEXT_ENCODER = new TextEncoder();
export const TEXT_DECODER = new TextDecoder();

const EMPTY_BYTES = new Uint8Array(0);
const PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=(), payment=(), usb=()';
const API_CSP = "default-src 'none'; frame-ancestors 'none'";
const EXTERNAL_FRAME_SRC_ORIGINS =
  'https://auth.cindy.com.cn https://auth.cindy.app https://challenges.cloudflare.com https://www.youtube.com https://www.youtube-nocookie.com';
const LOOPBACK_FRAME_SRC_ORIGINS =
  'http://127.0.0.1:* http://localhost:* http://sandbox.localhost:* https://127.0.0.1:* https://localhost:* https://sandbox.localhost:*';
const BASE_DOCUMENT_CSP_DIRECTIVES_PREFIX = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' data:",
  "style-src 'self' 'unsafe-inline' data:",
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob: https:",
  "font-src 'self' data:",
];
const BASE_DOCUMENT_CSP_DIRECTIVES_SUFFIX = [
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
];

const SERVER_SCRUB_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /\b(authorization|auth|token|access[_-]?token|refresh[_-]?token|secret|api[_-]?key)\s*[:=]\s*(?:Bearer|Basic|AgentNetGuest|AgentNet)\s+[^\r\n"',;}\]]+/gi,
    '$1=[REDACTED]',
  ],
  [
    /(['"])([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|private[_-]?key|signing[_-]?key|session[_-]?key|authorization|cookie|credential|ws[_-]?ticket)[A-Za-z0-9_.-]*|auth)\1\s*:\s*(['"])(?:\\.|[^\\])*?\3/gi,
    '$1$2$1:$3[REDACTED]$3',
  ],
  [
    /(\\+['"])([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|private[_-]?key|signing[_-]?key|session[_-]?key|authorization|cookie|credential|ws[_-]?ticket)[A-Za-z0-9_.-]*|auth)\1\s*:\s*\1(?:(?!\1).)*?\1/gi,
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
];

export interface ByteBodySource {
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type ReadBytesResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: 'too-large' | 'read-error' };

export type ReadTextResult =
  | { ok: true; text: string }
  | { ok: false; reason: 'too-large' | 'read-error' };

export type ReadJsonResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: 'too-large' | 'read-error' | 'invalid-json' };

export interface FixedLengthBodyWrap {
  body: ReadableStream<Uint8Array>;
  pipePromise: Promise<void> | null;
  didPipeFail: () => boolean;
  cancelForCleanup: () => Promise<void>;
  usedFixedLength: boolean;
}

export function jsonResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

export function buildDocumentCsp(allowLoopbackPlaintext: boolean, sandboxOrigin: string | null): string {
  const frameSrc = [
    "frame-src 'self' blob:",
    sandboxOrigin,
    EXTERNAL_FRAME_SRC_ORIGINS,
    allowLoopbackPlaintext ? LOOPBACK_FRAME_SRC_ORIGINS : null,
  ]
    .filter(Boolean)
    .join(' ');
  const connectSrc = allowLoopbackPlaintext
    ? "connect-src 'self' blob: data: https: wss: http: ws:"
    : "connect-src 'self' blob: data: https: wss:";
  return [
    ...BASE_DOCUMENT_CSP_DIRECTIVES_PREFIX,
    frameSrc,
    ...BASE_DOCUMENT_CSP_DIRECTIVES_SUFFIX,
    connectSrc,
  ].join('; ');
}

export function applyResponseHeaders(
  response: Response,
  url: URL,
  options: { isProxyPath: boolean; deployedVersion: string | null; sandboxOrigin: string | null },
): Response {
  const headers = new Headers(response.headers);
  headers.set('x-content-type-options', 'nosniff');
  headers.set('x-frame-options', 'DENY');
  headers.set('referrer-policy', 'strict-origin-when-cross-origin');
  headers.set('permissions-policy', PERMISSIONS_POLICY);
  const localhost = isLocalhost(url.hostname);
  if (url.protocol === 'https:' && !localhost) {
    headers.set('strict-transport-security', 'max-age=31536000');
  } else {
    headers.delete('strict-transport-security');
  }
  const contentType = (headers.get('content-type') ?? '').toLowerCase();
  if (options.isProxyPath) {
    headers.set('content-security-policy', API_CSP);
    if (options.deployedVersion && !headers.has('x-nara-version')) {
      headers.set('x-nara-version', options.deployedVersion);
    }
  } else if (contentType.startsWith('text/html')) {
    headers.set('content-security-policy', buildDocumentCsp(localhost, options.sandboxOrigin));
  }
  const body =
    response.status === 204 || response.status === 205 || response.status === 304 ? null : response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function isLocalhost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

export function isSameOrigin(request: Request, url: URL): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.origin === url.origin) return true;
    return isLocalhost(url.hostname) && isLocalhost(parsed.hostname);
  } catch {
    return false;
  }
}

export function isCrossSiteRequest(request: Request, url: URL): boolean {
  const fetchSite = request.headers.get('sec-fetch-site');
  if (!fetchSite) return false;
  if (fetchSite === 'same-origin') return false;
  return !(isLocalhost(url.hostname) && fetchSite === 'same-site');
}

export function encodeBase64Url(text: string): string {
  const bytes = TEXT_ENCODER.encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeBase64Url(value: string): string | null {
  if (!/^[A-Za-z0-9_-]{4,6000}$/.test(value)) return null;
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return TEXT_DECODER.decode(bytes);
  } catch {
    return null;
  }
}

export function readCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) return part.slice(idx + 1).trim();
  }
  return null;
}

export function sanitizeMimeType(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return 'application/octet-stream';
  const base = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (/^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/.test(base)) {
    return base;
  }
  return 'application/octet-stream';
}

export async function cancelBody(body: ReadableStream<Uint8Array> | null | undefined): Promise<void> {
  if (body && !body.locked) {
    await body.cancel().catch(() => undefined);
  }
}

export function parseDeclaredContentLength(headers: Headers): number | null {
  const raw = headers.get('content-length');
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseStrictPositiveContentLength(headers: Headers): number | null {
  const raw = headers.get('content-length')?.trim();
  if (!raw || !/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export async function readBodyBytesWithLimit(
  source: ByteBodySource,
  maxBytes: number,
): Promise<ReadBytesResult> {
  const declaredLength = parseDeclaredContentLength(source.headers);
  if (declaredLength !== null && declaredLength > maxBytes) {
    await cancelBody(source.body);
    return { ok: false, reason: 'too-large' };
  }
  if (!source.body) {
    try {
      const bytes = new Uint8Array(await source.arrayBuffer());
      if (bytes.byteLength > maxBytes) return { ok: false, reason: 'too-large' };
      return { ok: true, bytes };
    } catch {
      return { ok: false, reason: 'read-error' };
    }
  }
  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: 'too-large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: 'read-error' };
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return { ok: true, bytes: EMPTY_BYTES };
  if (chunks.length === 1) return { ok: true, bytes: chunks[0]! };
  const merged = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]!;
    merged.set(chunk, offset);
    offset += chunk.byteLength;
    chunks[i] = EMPTY_BYTES;
  }
  return { ok: true, bytes: merged };
}

export async function readTextWithByteLimit(
  source: ByteBodySource,
  maxBytes: number,
): Promise<ReadTextResult> {
  const result = await readBodyBytesWithLimit(source, maxBytes);
  if (!result.ok) return result;
  return { ok: true, text: TEXT_DECODER.decode(result.bytes) };
}

export async function readJsonWithByteLimit(
  source: ByteBodySource,
  maxBytes: number,
): Promise<ReadJsonResult> {
  const result = await readTextWithByteLimit(source, maxBytes);
  if (!result.ok) return result;
  try {
    return { ok: true, value: JSON.parse(result.text) as unknown };
  } catch {
    return { ok: false, reason: 'invalid-json' };
  }
}

export function wrapFixedLengthBody(
  body: ReadableStream<Uint8Array>,
  length: number,
): FixedLengthBodyWrap {
  const FixedLengthStreamCtor = (
    globalThis as unknown as {
      FixedLengthStream?: new (expectedLength: number) => TransformStream<Uint8Array, Uint8Array>;
    }
  ).FixedLengthStream;
  if (typeof FixedLengthStreamCtor !== 'function') {
    return {
      body,
      pipePromise: null,
      didPipeFail: () => false,
      cancelForCleanup: () => cancelBody(body),
      usedFixedLength: false,
    };
  }
  const fixedStream = new FixedLengthStreamCtor(length);
  const cleanupReason = new Error('Stream cancelled during cleanup');
  let pipeFailed = false;
  const pipePromise = body.pipeTo(fixedStream.writable).catch((err: unknown) => {
    if (err !== cleanupReason) {
      pipeFailed = true;
    }
  });
  return {
    body: fixedStream.readable,
    pipePromise,
    didPipeFail: () => pipeFailed,
    cancelForCleanup: async () => {
      if (!fixedStream.readable.locked) {
        await fixedStream.readable.cancel(cleanupReason).catch(() => undefined);
      }
    },
    usedFixedLength: true,
  };
}

export function scrubServerText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  let out = value.replace(/\0/g, '').trim();
  for (const [pattern, replacement] of SERVER_SCRUB_RULES) {
    out = out.replace(pattern, replacement);
  }
  return out.length > maxChars ? `${out.slice(0, Math.max(0, maxChars - 1))}…` : out;
}

export function extractUpstreamErrorDetail(
  parsed: unknown,
  fallbackCode: string,
  fallbackMessage: string,
): { code: string; message: string } {
  const errObj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  const nestedErr =
    errObj?.error && typeof errObj.error === 'object' ? (errObj.error as Record<string, unknown>) : null;
  const rawCode =
    typeof nestedErr?.code === 'string'
      ? nestedErr.code
      : typeof errObj?.code === 'string'
        ? errObj.code
        : '';
  const code = rawCode ? rawCode.replace(/[^A-Za-z0-9_.:/-]/g, '_').slice(0, 64) || fallbackCode : fallbackCode;
  const rawMessage =
    typeof nestedErr?.message === 'string'
      ? nestedErr.message
      : typeof errObj?.message === 'string'
        ? errObj.message
        : typeof errObj?.error === 'string'
          ? errObj.error
          : '';
  const message = scrubServerText(rawMessage, 240) || fallbackMessage;
  return { code, message };
}
