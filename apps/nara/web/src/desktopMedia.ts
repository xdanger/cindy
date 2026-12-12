/**
 * Desktop media URL resolution, Markdown destination preservation, and browser download helpers.
 *
 * Bridges Cindy Desktop media schemes (`cindy-media://`, `xdt-image://`, `xdt-video://`,
 * `xdt-audio://`, `xdt-file://`), `file://` URLs, and Desktop filesystem paths (POSIX, Windows,
 * `~/...`, and workspace-relative paths) to `device-link:media:fetch` URLs that Desktop's
 * `mediaFetch.ts` resolves and streams over E2EE Agent-Net (or authenticated fallback).
 */
import { defaultUrlTransform, type UrlTransform } from 'react-markdown';
import { api } from './api';
import {
  extractFileExt,
  isFetchableDesktopMediaUrl,
  isRemoteAttachmentRefString,
  sanitizeAttachmentFilename,
} from './attachments';
import { isMessageDeepLink } from './messageLinks';
import {
  MAX_BROWSER_IN_MEMORY_MEDIA_BYTES,
  buildRemoteThumbCacheKey,
  buildRemoteVideoCacheKey,
  isMediaPreflightUnsupportedError,
  isTransientAgentNetMediaError,
  parseMediaExceedsMaxBytesError,
  remoteMediaCache,
  remoteVideoCache,
  sentMediaPreviewCache,
  type AcquiredRemoteMediaEntry,
  type CachedRemoteMediaEntry,
} from './net/browserMedia';

export {
  buildRemoteThumbCacheKey,
  buildRemoteVideoCacheKey,
  isMediaPreflightUnsupportedError,
  isTransientAgentNetMediaError,
  parseMediaExceedsMaxBytesError,
};

export function lookupSentMediaPreview(url: string, sha256?: string) {
  return sentMediaPreviewCache.lookup(url, sha256);
}

export function peekCachedRemoteMedia(cacheKey: string): CachedRemoteMediaEntry | null {
  return remoteMediaCache.get(cacheKey);
}

export function acquireCachedRemoteMedia(cacheKey: string): AcquiredRemoteMediaEntry | null {
  return remoteMediaCache.acquire(cacheKey);
}

export function evictCachedRemoteMedia(cacheKey: string): void {
  remoteMediaCache.delete(cacheKey);
}

export function peekCachedRemoteVideo(cacheKey: string): CachedRemoteMediaEntry | null {
  return remoteVideoCache.get(cacheKey);
}

export function acquireCachedRemoteVideo(cacheKey: string): AcquiredRemoteMediaEntry | null {
  return remoteVideoCache.acquire(cacheKey);
}

export function acquireOrLoadRemoteVideo(
  cacheKey: string,
  load: (signal: AbortSignal) => Promise<CachedRemoteMediaEntry>,
  consumerSignal?: AbortSignal,
): Promise<AcquiredRemoteMediaEntry> {
  return remoteVideoCache.acquireOrLoad(cacheKey, load, consumerSignal);
}

export function joinInFlightRemoteVideo(
  cacheKey: string,
  consumerSignal?: AbortSignal,
): Promise<AcquiredRemoteMediaEntry | null> {
  return remoteVideoCache.joinInFlight(cacheKey, consumerSignal);
}

export function evictCachedRemoteVideo(cacheKey: string): void {
  remoteVideoCache.delete(cacheKey);
}

export const AUTO_PREVIEW_MAX_BYTES = 4 * 1024 * 1024;
export const BROWSER_DOWNLOAD_MAX_BYTES = MAX_BROWSER_IN_MEMORY_MEDIA_BYTES;

export interface DesktopMediaContext {
  executorId: string;
  executorOnline: boolean;
  workingDir?: string | null;
  projectDir?: string | null;
  sessionId?: string | null;
  remoteHostId?: string | null;
  /**
   * Folder that relative paths are resolved against when it is not the task folder, e.g. the
   * folder of an opened document for the links inside it. Access limits still use `workingDir`.
   */
  relativeBaseDir?: string | null;
}

export type ResolvedDesktopMediaTarget =
  | { kind: 'direct-image'; url: string; fileName: string }
  | { kind: 'external-link'; url: string }
  | {
      kind: 'desktop-image';
      /** Canonical fetch URL for explicit click / full-resolution viewing / download. */
      fetchUrl: string;
      /**
       * Scoped fetch URL for automatic inline preview (carries `baseDir` and `maxBytes` for local
       * path images inside `workingDir` so Desktop enforces symlink containment and fallback size).
       * Undefined when automatic preview is disallowed (e.g. path outside `workingDir`).
       */
      previewFetchUrl?: string;
      /** Whether this image may be auto-fetched on render without an explicit user click. */
      autoPreview: boolean;
      fileName: string;
      mimeType?: string;
    }
  | {
      kind: 'desktop-file';
      fetchUrl: string;
      fileName: string;
      mimeType?: string;
      mediaKind: 'video' | 'audio' | 'file';
      line?: number;
    }
  | { kind: 'unresolvable' };

export const RAW_NARA_IMAGE_SRC_PROP = 'data-nara-raw-src';
export const RAW_NARA_LINK_HREF_PROP = 'data-nara-raw-href';

const IMAGE_EXT_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
};

const VIDEO_EXT_MIME: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
};

const AUDIO_EXT_MIME: Readonly<Record<string, string>> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.opus': 'audio/opus',
};

const MIME_TO_DEFAULT_EXT: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
  'application/pdf': '.pdf',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/json': '.json',
  'application/zip': '.zip',
};

const WIN_ABS_RE = /^[A-Za-z]:[\\/]/;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const EXTERNAL_LINK_SCHEME_RE = /^(?:https?|mailto|tel|cindy|xdt-maker):/i;
const SCHEME_RELATIVE_WEB_RE = /^\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?(?:\/|\?|#|$)/i;
const HAS_FILE_EXT_RE = /\.[a-z0-9]{1,10}$/i;
const TRAILING_SEP_RE = /[\\/]$/;
const HOME_DIR_FROM_WORKDIR_RE = /^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:[\\/]Users[\\/][^\\/]+)/i;
const URL_WITH_DOUBLE_SLASH_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const BARE_FILE_LINE_LINK_RE = /^[^\s:/\\?#]+\.[a-z0-9]{1,10}:[1-9]\d{0,6}(?:[:-][1-9]\d{0,6})?(?:[?#]|$)/i;
const POSITIVE_LINE_NUMBER_RE = /^[1-9]\d{0,6}$/;
const LINE_RANGE_SUFFIX_RE = /^([1-9]\d{0,6})-([1-9]\d{0,6})$/;
const LINE_ANCHOR_SUFFIX_RE =
  /#L([1-9]\d{0,6})(?:[C:]([1-9]\d{0,6}))?(?:-L?([1-9]\d{0,6})(?:[C:]([1-9]\d{0,6}))?)?$/;

interface PathUrlConstraints {
  baseDir?: string;
  maxBytes?: number;
}

function safeDecodeURIComponent(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value.replace(/%(?![\da-f]{2})/gi, '%25'));
  } catch {
    return value;
  }
}

function stripQueryAndHash(value: string): string {
  const hashIdx = value.indexOf('#');
  const beforeHash = hashIdx >= 0 ? value.slice(0, hashIdx) : value;
  const queryIdx = beforeHash.indexOf('?');
  return queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
}

export function splitLocalLineSuffix(raw: string): { href: string; line?: number } {
  const href = raw.trim();
  if (!href) return { href };
  if (URL_WITH_DOUBLE_SLASH_RE.test(href) && !href.toLowerCase().startsWith('file://')) {
    return { href };
  }

  const anchor = LINE_ANCHOR_SUFFIX_RE.exec(href);
  if (anchor && anchor.index > 0) {
    const line = Number(anchor[1]);
    const column = anchor[2] !== undefined ? Number(anchor[2]) : undefined;
    const endLine = anchor[3] !== undefined ? Number(anchor[3]) : undefined;
    const endColumn = anchor[4] !== undefined ? Number(anchor[4]) : undefined;
    if (
      endLine !== undefined &&
      (endLine < line ||
        (endLine === line && column !== undefined && endColumn !== undefined && endColumn < column))
    ) {
      return { href };
    }
    return { href: href.slice(0, anchor.index), line };
  }

  const cut = href.search(/[?#]/);
  const path = cut >= 0 ? href.slice(0, cut) : href;
  const rest = cut >= 0 ? href.slice(cut) : '';
  const lastColon = path.lastIndexOf(':');
  if (lastColon <= 0) return { href };
  const lastPart = path.slice(lastColon + 1);
  const beforeLastPart = path.slice(0, lastColon);

  const rangeMatch = LINE_RANGE_SUFFIX_RE.exec(lastPart);
  if (rangeMatch) {
    const line = Number(rangeMatch[1]);
    if (Number(rangeMatch[2]) < line) return { href };
    return { href: beforeLastPart + rest, line };
  }

  if (!POSITIVE_LINE_NUMBER_RE.test(lastPart)) return { href };
  const previousColon = beforeLastPart.lastIndexOf(':');
  const previousPart = previousColon >= 0 ? beforeLastPart.slice(previousColon + 1) : '';
  const hasColumn = POSITIVE_LINE_NUMBER_RE.test(previousPart);
  const base = hasColumn ? beforeLastPart.slice(0, previousColon) : beforeLastPart;
  if (!base) return { href };
  return { href: base + rest, line: Number(hasColumn ? previousPart : lastPart) };
}

function extractBasename(pathOrUrl: string, fallback = 'attachment', isRawFsPath = false): string {
  const cleaned = (isRawFsPath ? pathOrUrl : stripQueryAndHash(pathOrUrl)).replace(/[\\/]+$/, '');
  const slash = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  const rawBase = slash >= 0 ? cleaned.slice(slash + 1) : cleaned;
  const decoded = (isRawFsPath ? rawBase : safeDecodeURIComponent(rawBase)).trim();
  return decoded || fallback;
}

function isWindowsPath(value: string): boolean {
  return WIN_ABS_RE.test(value);
}

/**
 * Collapse `.` and `..` segments in an absolute path while keeping separator style intact.
 * Returns null for relative, UNC (`\\...` / `//...`), or device-namespace paths.
 */
export function normalizeAbsolutePath(absPath: string): string | null {
  if (!absPath) return null;
  if (absPath.startsWith('\\\\') || absPath.startsWith('//') || /^\/\?\?\//.test(absPath)) {
    return null;
  }
  const winMatch = /^([A-Za-z]:)([\\/])/.exec(absPath);
  const sep = winMatch ? winMatch[2]! : '/';
  const prefix = winMatch ? `${winMatch[1]}${sep}` : absPath.startsWith('/') ? '/' : '';
  if (!prefix) return null;
  const rest = absPath.slice(prefix.length);
  const parts = rest.split(/[\\/]/);
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(part);
  }
  return `${prefix}${stack.join(sep)}`;
}

function inferHomeDirFromContext(ctx: DesktopMediaContext): string | null {
  for (const candidate of [ctx.workingDir, ctx.projectDir]) {
    if (!candidate) continue;
    const match = HOME_DIR_FROM_WORKDIR_RE.exec(candidate.trim());
    if (match?.[1]) return match[1];
  }
  return null;
}

function joinDesktopPath(baseDir: string, relPath: string): string | null {
  const rawBase = baseDir.trim();
  const trimmedBase = rawBase.replace(/[\\/]+$/, '');
  if (!trimmedBase && !rawBase.startsWith('/')) return null;
  const sep = isWindowsPath(rawBase) && rawBase.includes('\\') ? '\\' : '/';
  const cleanRel = relPath.replace(/^[\\/]+/, '');
  return normalizeAbsolutePath(`${trimmedBase}${sep}${cleanRel}`);
}

function isPathInsideWorkdir(absPath: string, workdir: string): boolean {
  const normChild = normalizeAbsolutePath(absPath);
  const normBase = normalizeAbsolutePath(workdir);
  if (!normChild || !normBase) return false;
  const caseInsensitive = isWindowsPath(normBase) || isWindowsPath(normChild);
  const c = (caseInsensitive ? normChild.toLowerCase() : normChild).replace(/\\/g, '/').replace(/\/+$/, '');
  const b = (caseInsensitive ? normBase.toLowerCase() : normBase).replace(/\\/g, '/').replace(/\/+$/, '');
  return c === b || c.startsWith(`${b}/`);
}

/**
 * Intersects two baseDir constraints by picking the narrower (deeper) directory when nested,
 * or returning null (fail-closed) when disjoint.
 */
function intersectBaseDirs(a: string | undefined, b: string | undefined): string | null | undefined {
  if (!a) return b;
  if (!b) return a;
  if (isPathInsideWorkdir(a, b)) return a;
  if (isPathInsideWorkdir(b, a)) return b;
  return null;
}

function intersectMaxBytes(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

function buildXdtFileUrl(
  absPath: string,
  ctx: DesktopMediaContext,
  scheme: 'xdt-file' | 'xdt-audio' = 'xdt-file',
  opts?: {
    enforceWorkdirBaseDir?: boolean;
    extraMaxBytes?: number;
    preserved?: PathUrlConstraints;
  },
): string | null {
  const normalized = normalizeAbsolutePath(absPath);
  if (!normalized) return null;

  const preservedBaseDir = opts?.preserved?.baseDir;
  if (preservedBaseDir && !isPathInsideWorkdir(normalized, preservedBaseDir)) {
    return null;
  }

  const isSsh = Boolean(ctx.remoteHostId?.trim());
  const workdir = ctx.workingDir?.trim() ?? '';
  let effectiveBaseDir = preservedBaseDir;

  if (opts?.enforceWorkdirBaseDir) {
    if (!workdir || !isPathInsideWorkdir(normalized, workdir)) {
      return null;
    }
    const intersected = intersectBaseDirs(effectiveBaseDir, workdir);
    if (intersected === null) return null;
    effectiveBaseDir = intersected;
  }

  const effectiveMaxBytes = intersectMaxBytes(opts?.preserved?.maxBytes, opts?.extraMaxBytes);

  if (isSsh) {
    const sessionId = ctx.sessionId?.trim() ?? '';
    if (!workdir || !sessionId || !isPathInsideWorkdir(normalized, workdir)) {
      return null;
    }
    const params = new URLSearchParams({
      path: normalized,
      sessionId,
      remoteHostId: ctx.remoteHostId!.trim(),
      workdir,
    });
    if (effectiveBaseDir) params.set('baseDir', effectiveBaseDir);
    if (effectiveMaxBytes !== undefined) params.set('maxBytes', String(effectiveMaxBytes));
    return `${scheme}://open?${params.toString()}`;
  }

  const params = new URLSearchParams({ path: normalized });
  if (effectiveBaseDir) params.set('baseDir', effectiveBaseDir);
  if (effectiveMaxBytes !== undefined) params.set('maxBytes', String(effectiveMaxBytes));
  return `${scheme}://open?${params.toString()}`;
}

/**
 * Parses an `xdt-file://` or `xdt-audio://` URL, returning both its path and any caller-supplied
 * `baseDir` / `maxBytes` constraints. Malformed constraints fail closed (`null`).
 */
function parseXdtPathUrl(url: string): { path: string; constraints: PathUrlConstraints } | null {
  try {
    if (/^xdt-(?:file|image|audio):\/\/\//i.test(url)) {
      const colonSlashIdx = url.indexOf('://');
      const raw = safeDecodeURIComponent(stripQueryAndHash(url.slice(colonSlashIdx + 3)));
      const normalized = /^\/[A-Za-z]:[\\/]/.test(raw) ? raw.slice(1) : raw;
      return normalized ? { path: normalized, constraints: {} } : null;
    }
    const parsed = new URL(url);
    const p = parsed.searchParams.get('path');
    if (!p) return null;

    const constraints: PathUrlConstraints = {};
    if (parsed.searchParams.has('baseDir')) {
      const rawBaseDir = parsed.searchParams.get('baseDir')?.trim() ?? '';
      const normBaseDir = rawBaseDir ? normalizeAbsolutePath(rawBaseDir) : null;
      if (!normBaseDir) return null;
      constraints.baseDir = normBaseDir;
    }
    if (parsed.searchParams.has('maxBytes')) {
      const rawMax = parsed.searchParams.get('maxBytes') ?? '';
      const n = Number(rawMax);
      if (!Number.isInteger(n) || n <= 0) return null;
      constraints.maxBytes = n;
    }
    return { path: p, constraints };
  } catch {
    return null;
  }
}

function extractPathFromFileUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'file:') return null;
    // Reject remote UNC hosts (`file://server/share/...`), allow empty host or localhost.
    if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
      return null;
    }
    let decoded = safeDecodeURIComponent(parsed.pathname);
    if (/^\/[A-Za-z]:[\\/]/.test(decoded)) {
      decoded = decoded.slice(1);
    }
    return decoded || null;
  } catch {
    return null;
  }
}

function classifyByExtension(
  pathOrUrl: string,
  fetchUrl: string,
  kindHint: 'image' | 'file' | 'auto',
  previewOpts?: { autoPreview: boolean; previewFetchUrl?: string; isRawFsPath?: boolean },
): ResolvedDesktopMediaTarget {
  const fileName = extractBasename(
    pathOrUrl,
    kindHint === 'image' ? 'image.png' : 'attachment',
    previewOpts?.isRawFsPath === true,
  );
  const ext = extractFileExt(fileName).toLowerCase();

  if (ext in VIDEO_EXT_MIME) {
    return {
      kind: 'desktop-file',
      fetchUrl,
      fileName,
      mimeType: VIDEO_EXT_MIME[ext],
      mediaKind: 'video',
    };
  }
  if (ext in AUDIO_EXT_MIME) {
    return {
      kind: 'desktop-file',
      fetchUrl,
      fileName,
      mimeType: AUDIO_EXT_MIME[ext],
      mediaKind: 'audio',
    };
  }
  const autoPreview = previewOpts?.autoPreview ?? true;
  const previewFetchUrl = autoPreview ? (previewOpts?.previewFetchUrl ?? fetchUrl) : undefined;
  if (ext in IMAGE_EXT_MIME) {
    return {
      kind: 'desktop-image',
      fetchUrl,
      ...(previewFetchUrl ? { previewFetchUrl } : {}),
      autoPreview,
      fileName,
      mimeType: IMAGE_EXT_MIME[ext],
    };
  }
  if (kindHint === 'image') {
    return {
      kind: 'desktop-image',
      fetchUrl,
      ...(previewFetchUrl ? { previewFetchUrl } : {}),
      autoPreview,
      fileName,
    };
  }
  return {
    kind: 'desktop-file',
    fetchUrl,
    fileName,
    mediaKind: 'file',
  };
}

function resolvePathTarget(
  absPath: string,
  ctx: DesktopMediaContext,
  kindHint: 'image' | 'file' | 'auto',
  preserved?: PathUrlConstraints,
): ResolvedDesktopMediaTarget {
  const fetchUrl = buildXdtFileUrl(absPath, ctx, 'xdt-file', { preserved });
  if (!fetchUrl) return { kind: 'unresolvable' };

  // `absPath` is already a decoded filesystem path (from URL parsing or Markdown decoding);
  // never strip `#` or `?` a second time when determining the filename/extension.
  const fileName = extractBasename(
    absPath,
    kindHint === 'image' ? 'image.png' : 'attachment',
    true,
  );
  const ext = extractFileExt(fileName).toLowerCase();
  const isKnownImageExt = ext in IMAGE_EXT_MIME;

  // Automatic inline preview policy (matches `docs/dev-rules/media-storage-and-protocols.md`):
  // - Only known image extensions inside `workingDir` auto-preview via `xdt-file://`, always
  //   carrying `baseDir=<workingDir>` + `maxBytes=AUTO_PREVIEW_MAX_BYTES` so symlinks cannot
  //   escape the task workspace and unverified out-of-workdir files require an explicit click.
  const scopedPreviewUrl = isKnownImageExt
    ? buildXdtFileUrl(absPath, ctx, 'xdt-file', {
        enforceWorkdirBaseDir: true,
        extraMaxBytes: AUTO_PREVIEW_MAX_BYTES,
        preserved,
      })
    : null;

  return classifyByExtension(absPath, fetchUrl, kindHint, {
    autoPreview: Boolean(scopedPreviewUrl),
    previewFetchUrl: scopedPreviewUrl ?? undefined,
    isRawFsPath: true,
  });
}

/**
 * Resolves a Markdown image `src`, Markdown link `href`, or attachment `url`/`path`
 * into a concrete rendering/download target.
 */
export function resolveDesktopMediaTarget(
  rawTarget: string | undefined | null,
  ctx?: DesktopMediaContext | null,
  opts?: { kindHint?: 'image' | 'file' | 'auto'; fromMarkdown?: boolean },
): ResolvedDesktopMediaTarget {
  const trimmed = rawTarget?.trim() ?? '';
  if (!trimmed) return { kind: 'unresolvable' };
  const kindHint = opts?.kindHint ?? 'auto';
  const fromMarkdown = opts?.fromMarkdown === true;

  // 1. Direct web / inline media URLs (plus scheme-relative web URLs in Markdown)
  if (/^https?:\/\//i.test(trimmed) || (fromMarkdown && SCHEME_RELATIVE_WEB_RE.test(trimmed))) {
    if (kindHint === 'image') {
      return { kind: 'direct-image', url: trimmed, fileName: extractBasename(trimmed, 'image') };
    }
    return { kind: 'external-link', url: trimmed };
  }
  if (/^(?:data:image\/|blob:)/i.test(trimmed)) {
    if (kindHint === 'image') {
      return { kind: 'direct-image', url: trimmed, fileName: 'image' };
    }
    return { kind: 'unresolvable' };
  }
  if (trimmed.startsWith('#') || EXTERNAL_LINK_SCHEME_RE.test(trimmed)) {
    return kindHint === 'image' ? { kind: 'unresolvable' } : { kind: 'external-link', url: trimmed };
  }

  // Everything below requires an active Desktop executor context.
  if (!ctx?.executorId) {
    return { kind: 'unresolvable' };
  }

  // Unmaterialized remote upload refs (`xdt-oss-attach://`, `cindy-peer-attach://`) are not fetchable yet.
  if (isRemoteAttachmentRefString(trimmed)) {
    return { kind: 'unresolvable' };
  }

  // 2. Hostless legacy local path schemes (`xdt-image:///...`, `xdt-file:///...`)
  if (/^xdt-(?:image|file):\/\/\//i.test(trimmed)) {
    const parsed = parseXdtPathUrl(trimmed);
    if (!parsed || TRAILING_SEP_RE.test(parsed.path)) return { kind: 'unresolvable' };
    return resolvePathTarget(parsed.path, ctx, kindHint, parsed.constraints);
  }

  // 3. Managed Desktop media schemes (`cindy-media://`, `xdt-image://`, `xdt-video://`, `xdt-audio://`)
  if (trimmed.startsWith('cindy-media://')) {
    return classifyByExtension(trimmed, trimmed, kindHint, { autoPreview: true });
  }
  if (trimmed.startsWith('xdt-image://')) {
    return {
      kind: 'desktop-image',
      fetchUrl: trimmed,
      previewFetchUrl: trimmed,
      autoPreview: true,
      fileName: extractBasename(trimmed, 'image.png'),
    };
  }
  if (trimmed.startsWith('xdt-video://')) {
    return {
      kind: 'desktop-file',
      fetchUrl: trimmed,
      fileName: extractBasename(trimmed, 'video.mp4'),
      mediaKind: 'video',
    };
  }
  if (trimmed.startsWith('xdt-audio://')) {
    const parsed = parseXdtPathUrl(trimmed);
    if (!parsed) return { kind: 'unresolvable' };
    if (TRAILING_SEP_RE.test(parsed.path)) return { kind: 'unresolvable' };
    const fetchUrl = buildXdtFileUrl(parsed.path, ctx, 'xdt-audio', { preserved: parsed.constraints });
    if (!fetchUrl) return { kind: 'unresolvable' };
    return {
      kind: 'desktop-file',
      fetchUrl,
      fileName: extractBasename(parsed.path, 'audio.mp3', true),
      mediaKind: 'audio',
    };
  }

  // 4. `xdt-file://open?path=...` (preserve and enforce existing baseDir/maxBytes constraints)
  if (trimmed.startsWith('xdt-file://')) {
    const parsed = parseXdtPathUrl(trimmed);
    if (!parsed || TRAILING_SEP_RE.test(parsed.path)) return { kind: 'unresolvable' };
    return resolvePathTarget(parsed.path, ctx, kindHint, parsed.constraints);
  }

  const linked = fromMarkdown && kindHint === 'file' ? splitLocalLineSuffix(trimmed) : { href: trimmed };

  // 5. `file://...`
  if (/^file:\/\//i.test(trimmed)) {
    const absPath = extractPathFromFileUrl(linked.href);
    if (!absPath || TRAILING_SEP_RE.test(absPath)) return { kind: 'unresolvable' };
    return withLinkedLine(resolvePathTarget(absPath, ctx, kindHint), linked.line);
  }

  // 6. Reject any other unknown URL scheme (e.g. `javascript:`, `ftp:`, `data:text/html`)
  if (
    URL_SCHEME_RE.test(trimmed) &&
    !WIN_ABS_RE.test(trimmed) &&
    !(linked.line !== undefined && BARE_FILE_LINE_LINK_RE.test(trimmed))
  ) {
    return { kind: 'unresolvable' };
  }

  // 7. Raw filesystem path: POSIX absolute, Windows absolute, `~/...`, or workspace-relative.
  // Markdown destinations follow CommonMark URL syntax (query/hash + percent-encoding),
  // whereas raw Desktop attachment paths are literal filesystem paths that may contain `#`, `?`, or `%`.
  const cleanPath = fromMarkdown ? safeDecodeURIComponent(stripQueryAndHash(linked.href)) : trimmed;
  if (!cleanPath || TRAILING_SEP_RE.test(cleanPath)) {
    return { kind: 'unresolvable' };
  }
  // Drop URL-style leading slash on Windows drive paths (`/C:/foo/bar.png` -> `C:/foo/bar.png`)
  const rawFsPath = /^\/[A-Za-z]:[\\/]/.test(cleanPath) ? cleanPath.slice(1) : cleanPath;

  const isAbs = rawFsPath.startsWith('/') || WIN_ABS_RE.test(rawFsPath);
  const isHome = rawFsPath.startsWith('~/') || rawFsPath.startsWith('~\\');

  // For `<a href>` links, require path-like shape (absolute, home, contains separator, or has extension)
  // so plain non-path words like `[foo](bar)` do not turn into bogus download links.
  // Explicit absolute paths (including extensionless files like `/repo/Makefile`) stay clickable.
  if (kindHint === 'file') {
    const hasSep = rawFsPath.includes('/') || rawFsPath.includes('\\');
    const hasExt = HAS_FILE_EXT_RE.test(rawFsPath);
    if (!isAbs && !isHome && !hasSep && !hasExt) {
      return { kind: 'unresolvable' };
    }
  }

  let resolvedAbs: string | null = null;
  if (isAbs) {
    resolvedAbs = normalizeAbsolutePath(rawFsPath);
  } else if (isHome) {
    const homeDir = inferHomeDirFromContext(ctx);
    if (!homeDir) return { kind: 'unresolvable' };
    resolvedAbs = joinDesktopPath(homeDir, rawFsPath.slice(2));
  } else {
    const baseDir = ctx.relativeBaseDir?.trim() || ctx.workingDir?.trim();
    if (!baseDir) return { kind: 'unresolvable' };
    resolvedAbs = joinDesktopPath(baseDir, rawFsPath);
  }

  if (!resolvedAbs) return { kind: 'unresolvable' };
  return withLinkedLine(resolvePathTarget(resolvedAbs, ctx, kindHint), linked.line);
}

function withLinkedLine(target: ResolvedDesktopMediaTarget, line: number | undefined): ResolvedDesktopMediaTarget {
  return line !== undefined && target.kind === 'desktop-file' ? { ...target, line } : target;
}

export function resolveScopedRelativeMediaUrl(
  rawRelativeUri: string,
  baseDir: string,
  ctx: DesktopMediaContext,
  maxBytes?: number,
): string | null {
  if (!baseDir || /[\u0000-\u001f\u007f]/.test(baseDir)) return null;
  const normBaseDir = normalizeAbsolutePath(baseDir.trim());
  if (!normBaseDir) return null;
  if (ctx.remoteHostId?.trim() && !normBaseDir.startsWith('/')) return null;

  if (maxBytes !== undefined && (!Number.isInteger(maxBytes) || maxBytes <= 0)) {
    return null;
  }

  if (!rawRelativeUri || /[\u0000-\u001f\u007f]/.test(rawRelativeUri)) return null;
  const trimmedRaw = rawRelativeUri.trim();
  if (!trimmedRaw || URL_SCHEME_RE.test(trimmedRaw) || trimmedRaw.startsWith('//')) return null;

  const cleanUri = stripQueryAndHash(rawRelativeUri);
  if (!cleanUri) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(cleanUri);
  } catch {
    return null;
  }
  if (!decoded || /[\u0000-\u001f\u007f]/.test(decoded) || !decoded.trim()) return null;

  const trimmedDecoded = decoded.trim();
  if (
    URL_SCHEME_RE.test(trimmedDecoded) ||
    /^[A-Za-z]:/.test(trimmedDecoded) ||
    trimmedDecoded.startsWith('/') ||
    trimmedDecoded.startsWith('\\') ||
    /^~(?:[\\/]|$)/.test(trimmedDecoded) ||
    decoded.startsWith('/') ||
    decoded.startsWith('\\') ||
    TRAILING_SEP_RE.test(decoded)
  ) {
    return null;
  }

  const baseIsWin = isWindowsPath(normBaseDir);
  const segments: string[] = [];
  for (const part of decoded.split(/[\\/]/)) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    if (baseIsWin && (part.includes(':') || /[\s.]$/.test(part))) return null;
    segments.push(part);
  }
  if (segments.length === 0) return null;

  const sep = baseIsWin && normBaseDir.includes('\\') ? '\\' : '/';
  const joined = normBaseDir.endsWith(sep)
    ? `${normBaseDir}${segments.join(sep)}`
    : `${normBaseDir}${sep}${segments.join(sep)}`;
  const childAbs = normalizeAbsolutePath(joined);
  if (!childAbs || !isPathInsideWorkdir(childAbs, normBaseDir)) return null;

  const normChildCmp = (baseIsWin ? childAbs.toLowerCase() : childAbs).replace(/\\/g, '/').replace(/\/+$/, '');
  const normBaseCmp = (baseIsWin ? normBaseDir.toLowerCase() : normBaseDir).replace(/\\/g, '/').replace(/\/+$/, '');
  if (normChildCmp === normBaseCmp) return null;

  const cappedMaxBytes =
    maxBytes !== undefined ? Math.min(maxBytes, BROWSER_DOWNLOAD_MAX_BYTES) : undefined;
  return buildXdtFileUrl(childAbs, ctx, 'xdt-file', {
    preserved: { baseDir: normBaseDir },
    extraMaxBytes: cappedMaxBytes,
  });
}

/**
 * Adds a browser-safe `maxBytes` cap onto an `xdt-file://` or `xdt-audio://` URL (intersecting
 * with any existing `maxBytes`) so Desktop refuses oversized files before uploading to the relay.
 */
export function applyBrowserDownloadSizeCap(
  fetchUrl: string,
  maxBytes = BROWSER_DOWNLOAD_MAX_BYTES,
): string {
  if (!fetchUrl.startsWith('xdt-file://') && !fetchUrl.startsWith('xdt-audio://')) {
    return fetchUrl;
  }
  try {
    const parsed = new URL(fetchUrl);
    const existingRaw = parsed.searchParams.get('maxBytes');
    const existing = existingRaw !== null ? Number(existingRaw) : undefined;
    const cap =
      existing !== undefined && Number.isInteger(existing) && existing > 0
        ? Math.min(existing, maxBytes)
        : maxBytes;
    parsed.searchParams.set('maxBytes', String(cap));
    return parsed.toString();
  } catch {
    return fetchUrl;
  }
}

/**
 * Custom `react-markdown` `urlTransform` used when rendering Desktop-connected messages.
 * Preserves Desktop media schemes, `file://`, Windows drive paths, and `data:image/` images
 * while keeping `defaultUrlTransform` safety for everything else.
 */
export const desktopMediaUrlTransform: UrlTransform = (url, key) => {
  if (
    isFetchableDesktopMediaUrl(url) ||
    url.startsWith('file://') ||
    WIN_ABS_RE.test(url) ||
    (key === 'src' && url.startsWith('data:image/')) ||
    (key === 'href' && isMessageDeepLink(url))
  ) {
    return url;
  }
  return defaultUrlTransform(url);
};

interface MdastLikeNode {
  type?: string;
  identifier?: string;
  url?: string;
  children?: MdastLikeNode[];
  data?: { hProperties?: Record<string, unknown>; [key: string]: unknown };
}

function isLocalMarkdownDestination(url: string): boolean {
  return (
    WIN_ABS_RE.test(url) ||
    url.startsWith('file://') ||
    /^xdt-(?:image|file):\/\/\//i.test(url) ||
    !URL_SCHEME_RE.test(url) ||
    BARE_FILE_LINE_LINK_RE.test(url)
  );
}

function walkMdast(node: MdastLikeNode, visitor: (n: MdastLikeNode) => void): void {
  visitor(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      walkMdast(child, visitor);
    }
  }
}

/**
 * Remark plugin that snapshots the raw Markdown destination of images and local links
 * before `mdast-to-hast` percent-encodes Windows backslashes or re-encodes escapes.
 */
export function remarkPreserveDesktopDestinations() {
  return (tree: MdastLikeNode) => {
    const definitions = new Map<string, string>();
    walkMdast(tree, (node) => {
      if (node.type === 'definition' && typeof node.identifier === 'string' && typeof node.url === 'string') {
        const key = node.identifier.toLowerCase();
        if (!definitions.has(key)) definitions.set(key, node.url);
      }
    });

    walkMdast(tree, (node) => {
      const isImage = node.type === 'image' || node.type === 'imageReference';
      const isLink = node.type === 'link' || node.type === 'linkReference';
      if (!isImage && !isLink) return;

      const rawUrl =
        node.type === 'imageReference' || node.type === 'linkReference'
          ? typeof node.identifier === 'string'
            ? definitions.get(node.identifier.toLowerCase())
            : undefined
          : typeof node.url === 'string'
            ? node.url
            : undefined;
      if (!rawUrl) return;

      if (isLink && !isLocalMarkdownDestination(rawUrl) && !isFetchableDesktopMediaUrl(rawUrl)) {
        return;
      }

      const propName = isImage ? RAW_NARA_IMAGE_SRC_PROP : RAW_NARA_LINK_HREF_PROP;
      node.data = {
        ...node.data,
        hProperties: {
          ...(node.data?.hProperties ?? {}),
          [propName]: rawUrl,
        },
      };
    });
  };
}

export function ensureDownloadFilename(rawName: string, mimeType?: string): string {
  const safe = sanitizeAttachmentFilename(rawName, mimeType);
  if (extractFileExt(safe)) return safe;
  const normalizedMime = mimeType?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const ext = MIME_TO_DEFAULT_EXT[normalizedMime];
  return ext ? `${safe}${ext}` : safe;
}

function triggerAnchorDownload(href: string, fileName: string): void {
  if (typeof document === 'undefined') return;
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = fileName;
  anchor.rel = 'noopener noreferrer';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
  }
}

/**
 * Triggers a browser file download for any already-resolved `blob:`, `data:`, or `http(s):` URL.
 * Always propagates HTTP / CORS / network failures so callers never falsely report success.
 */
export async function downloadResolvedUrl(
  url: string,
  fileName: string,
  opts?: { mimeType?: string; signal?: AbortSignal },
): Promise<void> {
  const downloadName = ensureDownloadFilename(fileName, opts?.mimeType);
  if (url.startsWith('blob:') || url.startsWith('data:')) {
    triggerAnchorDownload(url, downloadName);
    return;
  }

  const response = await fetch(url, { signal: opts?.signal });
  if (!response.ok) {
    throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
  }
  const blob = await response.blob();
  opts?.signal?.throwIfAborted();
  const objectUrl = URL.createObjectURL(blob);
  const resolvedName = ensureDownloadFilename(fileName, blob.type || opts?.mimeType);
  triggerAnchorDownload(objectUrl, resolvedName);
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}

/**
 * Fetches full original bytes for a Desktop media/file URL via `device-link:media:fetch`
 * (`thumbnail: false`) and triggers a browser download.
 */
export async function downloadDesktopMedia(opts: {
  executorId: string;
  fetchUrl: string;
  fileName: string;
  sha256?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const localHit = sentMediaPreviewCache.lookup(opts.fetchUrl, opts.sha256);
  if (localHit) {
    await downloadResolvedUrl(localHit.url, opts.fileName, {
      mimeType: localHit.mimeType,
      signal: opts.signal,
    });
    return;
  }

  const boundedUrl = applyBrowserDownloadSizeCap(opts.fetchUrl);
  const fetched = await api.fetchRemoteMedia(opts.executorId, boundedUrl, {
    thumbnail: false,
    sha256: opts.sha256,
    signal: opts.signal,
  });

  try {
    const downloadName = ensureDownloadFilename(opts.fileName, fetched.mimeType);
    if (fetched.url.startsWith('blob:') || fetched.url.startsWith('data:')) {
      triggerAnchorDownload(fetched.url, downloadName);
      if (fetched.revoke) {
        const revoke = fetched.revoke;
        setTimeout(() => revoke(), 60_000);
      }
      return;
    }

    await downloadResolvedUrl(fetched.url, downloadName, {
      mimeType: fetched.mimeType,
      signal: opts.signal,
    });
    fetched.revoke?.();
  } catch (err) {
    fetched.revoke?.();
    throw err;
  }
}
