import { api } from './api';
import { normalizeAbsolutePath } from './desktopMedia';
import {
  FilePreviewGoneError,
  FilePreviewOversizeError,
  isFilePreviewGoneRefusal,
  isFilePreviewOversizeRefusal,
} from './filePreview';
import {
  encodeBytesBase64,
  jsDataModuleUrl,
  rewriteEsModuleSpecifiers,
} from './mcpApps/packageSrcdoc';

export const HTML_SITE_MAX_FILES = 32;
export const HTML_SITE_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const HTML_SITE_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
export const HTML_SITE_MAX_OUTPUT_CHARS = 8 * 1024 * 1024;
const HTML_SITE_FETCH_CONCURRENCY = 4;
const HTML_SITE_MAX_CSS_DEPTH = 4;
const HTML_SITE_MAX_JS_DEPTH = 6;

const SITE_ASSET_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

const HAS_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WIN_ABS_RE = /^[A-Za-z]:[\\/]/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ICON_LINK_RELS = new Set(['icon', 'shortcut icon', 'apple-touch-icon']);

export interface ResolvedSiteAsset {
  relPath: string;
  mimeType: string;
  fragment: string;
}

export interface HtmlSiteBundleResult {
  html: string;
  bundledCount: number;
  failedCount: number;
  transientFailedCount: number;
  skippedCount: number;
}

export type SiteFileFetcher = (params: {
  relPath: string;
  absPath: string;
  fetchUrl: string;
  maxBytes: number;
  signal: AbortSignal;
}) => Promise<Uint8Array | null>;

export function siteAssetMimeFor(relPath: string): string | null {
  const dot = relPath.lastIndexOf('.');
  if (dot < 0) return null;
  const slash = Math.max(relPath.lastIndexOf('/'), relPath.lastIndexOf('\\'));
  if (dot < slash) return null;
  return SITE_ASSET_MIME_BY_EXT[relPath.slice(dot).toLowerCase()] ?? null;
}

function decodeHtmlEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(/&(#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) return whole;
      if (code >= 0xd800 && code <= 0xdfff) return whole;
      return String.fromCodePoint(code);
    }
    switch (body.toLowerCase()) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default:
        return whole;
    }
  });
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function sanitizeInlineStyleText(cssText: string): string {
  return cssText.replace(/<(?=\/style(?:[\t\n\f\r />]|$))/gi, '\\3c ');
}

export function resolveSiteRelativeAssetPath(
  fromRelPath: string,
  rawRef: string,
): ResolvedSiteAsset | null {
  const trimmed = decodeHtmlEntities(rawRef).trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  if (trimmed.startsWith('#') || trimmed.startsWith('//')) return null;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return null;
  if (HAS_SCHEME_RE.test(trimmed) || WIN_ABS_RE.test(trimmed)) return null;

  const hashIdx = trimmed.indexOf('#');
  const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx) : '';
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const queryIdx = beforeHash.indexOf('?');
  const pathPart = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
  if (!pathPart) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    return null;
  }
  if (!decoded || CONTROL_CHAR_RE.test(decoded)) return null;

  const baseSegments = fromRelPath.includes('/')
    ? fromRelPath.split('/').slice(0, -1).filter(Boolean)
    : [];
  const stack = [...baseSegments];
  const segments = decoded.split(/[\\/]/);

  for (const seg of segments) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (baseSegments.length === 0 || stack.length === 0) return null;
      stack.pop();
      continue;
    }
    if (seg.startsWith('.') || seg.includes(':')) return null;
    stack.push(seg);
  }

  if (stack.length === 0) return null;
  const relPath = stack.join('/');
  const mimeType = siteAssetMimeFor(relPath);
  if (!mimeType) return null;
  return { relPath, mimeType, fragment };
}

export function buildSiteAssetAbsPath(baseDir: string, relPath: string): string | null {
  const normBase = normalizeAbsolutePath(baseDir);
  if (!normBase || !relPath) return null;
  const isWin = WIN_ABS_RE.test(normBase);
  const sep = isWin && normBase.includes('\\') ? '\\' : '/';
  const cleanBase = normBase.replace(/[\\/]+$/, '');
  const tail = isWin && sep === '\\' ? relPath.replace(/\//g, '\\') : relPath;
  return `${cleanBase || '/'}${cleanBase ? sep : ''}${tail}`;
}

export function buildSiteAssetFetchUrl(
  baseDir: string,
  relPath: string,
  maxBytes: number,
): { absPath: string; fetchUrl: string } | null {
  const normBase = normalizeAbsolutePath(baseDir);
  const absPath = buildSiteAssetAbsPath(baseDir, relPath);
  if (!normBase || !absPath || !Number.isInteger(maxBytes) || maxBytes <= 0) return null;
  const params = new URLSearchParams({
    path: absPath,
    baseDir: normBase,
    maxBytes: String(maxBytes),
  });
  return { absPath, fetchUrl: `xdt-file://open?${params.toString()}` };
}

interface ParsedAttr {
  name: string;
  lowerName: string;
  value: string | null;
}

function parseTagAttrs(attrSlice: string): { attrs: ParsedAttr[]; selfClosing: boolean } {
  const attrs: ParsedAttr[] = [];
  let i = 0;
  const len = attrSlice.length;
  let selfClosing = false;

  while (i < len) {
    while (i < len && /\s/.test(attrSlice[i]!)) i += 1;
    if (i >= len) break;
    if (attrSlice[i] === '/' && i === len - 1) {
      selfClosing = true;
      break;
    }
    if (attrSlice[i] === '/') {
      i += 1;
      continue;
    }
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(attrSlice[i]!)) i += 1;
    const name = attrSlice.slice(nameStart, i);
    if (!name) {
      i += 1;
      continue;
    }
    while (i < len && /\s/.test(attrSlice[i]!)) i += 1;
    let value: string | null = null;
    if (attrSlice[i] === '=') {
      i += 1;
      while (i < len && /\s/.test(attrSlice[i]!)) i += 1;
      if (attrSlice[i] === '"' || attrSlice[i] === "'") {
        const quote = attrSlice[i]!;
        const start = i + 1;
        const close = attrSlice.indexOf(quote, start);
        if (close >= 0) {
          value = decodeHtmlEntities(attrSlice.slice(start, close));
          i = close + 1;
        } else {
          value = decodeHtmlEntities(attrSlice.slice(start));
          i = len;
        }
      } else {
        const start = i;
        while (i < len && !/[\s>]/.test(attrSlice[i]!)) i += 1;
        value = decodeHtmlEntities(attrSlice.slice(start, i));
      }
    }
    attrs.push({ name, lowerName: name.toLowerCase(), value });
  }
  return { attrs, selfClosing };
}

function serializeTag(tagName: string, attrs: readonly ParsedAttr[], selfClosing: boolean): string {
  const rendered = attrs.map((attr) =>
    attr.value === null ? attr.name : `${attr.name}="${escapeHtmlAttr(attr.value)}"`,
  );
  const body = rendered.length > 0 ? ` ${rendered.join(' ')}` : '';
  return `<${tagName}${body}${selfClosing ? ' /' : ''}>`;
}

function findTagClose(html: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function findCloseTag(html: string, tagName: string, from: number): { start: number; end: number } | null {
  const re = new RegExp(`</${tagName}(?=[\\s/>])[^>]*>`, 'gi');
  re.lastIndex = from;
  const match = re.exec(html);
  if (!match) return null;
  return { start: match.index, end: match.index + match[0].length };
}

function decodeCssString(raw: string): string {
  return raw.slice(1, -1).replace(/\\(.)/g, '$1');
}

function collectCssRefs(
  cssText: string,
  fromRelPath: string,
  stopOnFirst = false,
): { imports: ResolvedSiteAsset[]; assets: ResolvedSiteAsset[] } {
  const imports: ResolvedSiteAsset[] = [];
  const assets: ResolvedSiteAsset[] = [];
  const seenImports = new Set<string>();
  const seenAssets = new Set<string>();
  let i = 0;
  const len = cssText.length;

  while (i < len && (!stopOnFirst || (imports.length === 0 && assets.length === 0))) {
    const ch = cssText[i]!;
    if (ch === '/' && cssText[i + 1] === '*') {
      const end = cssText.indexOf('*/', i + 2);
      i = end >= 0 ? end + 2 : len;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i += 1;
      while (i < len && cssText[i] !== ch) {
        if (cssText[i] === '\\') i += 2;
        else i += 1;
      }
      i = Math.min(len, i + 1);
      continue;
    }
    if (ch === '@' && /^@import\b/i.test(cssText.slice(i, i + 8))) {
      let pos = i + 7;
      while (pos < len && /\s/.test(cssText[pos]!)) pos += 1;
      let rawRef: string | null = null;
      if (cssText[pos] === '"' || cssText[pos] === "'") {
        const quote = cssText[pos]!;
        const start = pos;
        pos += 1;
        while (pos < len && cssText[pos] !== quote) {
          if (cssText[pos] === '\\') pos += 2;
          else pos += 1;
        }
        pos = Math.min(len, pos + 1);
        rawRef = decodeCssString(cssText.slice(start, pos));
      } else if (/^url\s*\(/i.test(cssText.slice(pos, pos + 12))) {
        const open = cssText.indexOf('(', pos);
        let p = open + 1;
        while (p < len && /\s/.test(cssText[p]!)) p += 1;
        if (cssText[p] === '"' || cssText[p] === "'") {
          const quote = cssText[p]!;
          const start = p;
          p += 1;
          while (p < len && cssText[p] !== quote) {
            if (cssText[p] === '\\') p += 2;
            else p += 1;
          }
          p = Math.min(len, p + 1);
          rawRef = decodeCssString(cssText.slice(start, p));
          while (p < len && /\s/.test(cssText[p]!)) p += 1;
          if (cssText[p] === ')') p += 1;
        } else {
          const close = cssText.indexOf(')', p);
          if (close >= 0) {
            rawRef = cssText.slice(p, close).trim();
            p = close + 1;
          }
        }
        pos = p;
      }
      const semi = cssText.indexOf(';', pos);
      if (rawRef && semi >= 0) {
        const resolved = resolveSiteRelativeAssetPath(fromRelPath, rawRef);
        if (resolved && resolved.mimeType === 'text/css' && !seenImports.has(resolved.relPath)) {
          seenImports.add(resolved.relPath);
          imports.push(resolved);
        }
        i = semi + 1;
        continue;
      }
    }
    if (
      (ch === 'u' || ch === 'U') &&
      /^url\s*\(/i.test(cssText.slice(i, i + 12)) &&
      (i === 0 || !/[a-zA-Z0-9_-]/.test(cssText[i - 1]!))
    ) {
      const open = cssText.indexOf('(', i);
      let pos = open + 1;
      while (pos < len && /\s/.test(cssText[pos]!)) pos += 1;
      let rawRef: string | null = null;
      let closePos = -1;
      if (cssText[pos] === '"' || cssText[pos] === "'") {
        const quote = cssText[pos]!;
        const start = pos;
        pos += 1;
        while (pos < len && cssText[pos] !== quote) {
          if (cssText[pos] === '\\') pos += 2;
          else pos += 1;
        }
        pos = Math.min(len, pos + 1);
        rawRef = decodeCssString(cssText.slice(start, pos));
        while (pos < len && /\s/.test(cssText[pos]!)) pos += 1;
        if (cssText[pos] === ')') closePos = pos;
      } else {
        const close = cssText.indexOf(')', pos);
        if (close >= 0) {
          rawRef = cssText.slice(pos, close).trim();
          closePos = close;
        }
      }
      if (rawRef && closePos >= 0) {
        const resolved = resolveSiteRelativeAssetPath(fromRelPath, rawRef);
        if (resolved && !seenAssets.has(resolved.relPath)) {
          seenAssets.add(resolved.relPath);
          assets.push(resolved);
        }
        i = closePos + 1;
        continue;
      }
    }
    i += 1;
  }
  return { imports, assets };
}

function parseSrcsetUrls(srcset: string): string[] {
  const urls: string[] = [];
  let i = 0;
  const len = srcset.length;
  while (i < len) {
    while (i < len && /[\s,]/.test(srcset[i]!)) i += 1;
    if (i >= len) break;
    const start = i;
    while (i < len && !/\s/.test(srcset[i]!)) {
      if (srcset[i] === ',' && !srcset.slice(start, i).startsWith('data:')) break;
      i += 1;
    }
    const rawUrl = srcset.slice(start, i);
    if (rawUrl) urls.push(rawUrl);
    while (i < len && srcset[i] !== ',') i += 1;
  }
  return urls;
}

const JS_IMPORT_KEYWORD_RE = /\b(?:import|export)\b/;
const JS_LOCAL_SPECIFIER_EXT_RE = /\.m?js\b/i;

function mayContainLocalJsImports(jsSource: string): boolean {
  return JS_IMPORT_KEYWORD_RE.test(jsSource) && JS_LOCAL_SPECIFIER_EXT_RE.test(jsSource);
}

function collectJsModuleRefs(
  jsSource: string,
  fromRelPath: string,
  stopOnFirst = false,
): ResolvedSiteAsset[] {
  if (!mayContainLocalJsImports(jsSource)) return [];
  const refs: ResolvedSiteAsset[] = [];
  const seen = new Set<string>();
  rewriteEsModuleSpecifiers(jsSource, (specifier) => {
    if (stopOnFirst && refs.length > 0) return null;
    const resolved = resolveSiteRelativeAssetPath(fromRelPath, specifier);
    if (resolved && resolved.mimeType === 'text/javascript' && !seen.has(resolved.relPath)) {
      seen.add(resolved.relPath);
      refs.push(resolved);
    }
    return null;
  });
  return refs;
}

function isExecutableJsScriptType(typeAttr: string | null | undefined): boolean {
  const normalized = (typeAttr ?? '').trim().toLowerCase();
  return (
    normalized === '' ||
    normalized === 'module' ||
    normalized === 'text/javascript' ||
    normalized === 'application/javascript'
  );
}

function collectHtmlRootRefs(html: string, stopOnFirst = false): ResolvedSiteAsset[] {
  const refs: ResolvedSiteAsset[] = [];
  const seen = new Set<string>();
  const appendResolved = (resolved: ResolvedSiteAsset) => {
    if ((stopOnFirst && refs.length > 0) || seen.has(resolved.relPath)) return;
    seen.add(resolved.relPath);
    refs.push(resolved);
  };
  const appendMany = (items: readonly ResolvedSiteAsset[]) => {
    for (const item of items) {
      appendResolved(item);
      if (stopOnFirst && refs.length > 0) return;
    }
  };
  const push = (raw: string | null | undefined, allowedMime?: string) => {
    if (!raw || (stopOnFirst && refs.length > 0)) return;
    const resolved = resolveSiteRelativeAssetPath('', raw);
    if (!resolved) return;
    if (allowedMime && resolved.mimeType !== allowedMime) return;
    appendResolved(resolved);
  };

  let i = 0;
  const len = html.length;
  while (i < len && (!stopOnFirst || refs.length === 0)) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end >= 0 ? end + 3 : len;
      continue;
    }
    const openMatch = /^<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/.exec(html.slice(lt, lt + 64));
    if (!openMatch) {
      i = lt + 1;
      continue;
    }
    const tagName = openMatch[1]!.toLowerCase();
    const closeIdx = findTagClose(html, lt + openMatch[0].length);
    if (closeIdx < 0) break;
    const { attrs } = parseTagAttrs(html.slice(lt + openMatch[0].length, closeIdx));
    const attrVal = (name: string) => attrs.find((a) => a.lowerName === name)?.value;

    const styleAttr = attrVal('style');
    if (styleAttr) {
      const { assets } = collectCssRefs(styleAttr, '', stopOnFirst);
      appendMany(assets);
    }

    if (tagName === 'style') {
      const closeTag = findCloseTag(html, 'style', closeIdx + 1);
      const bodyEnd = closeTag ? closeTag.start : len;
      const body = html.slice(closeIdx + 1, bodyEnd);
      const { imports, assets } = collectCssRefs(body, '', stopOnFirst);
      appendMany(imports);
      appendMany(assets);
      i = closeTag ? closeTag.end : len;
      continue;
    }

    if (tagName === 'script') {
      const src = attrVal('src');
      const isExecutableJs = isExecutableJsScriptType(attrVal('type'));
      if (src) push(src, 'text/javascript');
      const closeTag = findCloseTag(html, 'script', closeIdx + 1);
      const bodyEnd = closeTag ? closeTag.start : len;
      if (!src && isExecutableJs && (!stopOnFirst || refs.length === 0)) {
        appendMany(collectJsModuleRefs(html.slice(closeIdx + 1, bodyEnd), '', stopOnFirst));
      }
      i = closeTag ? closeTag.end : len;
      continue;
    }

    if (tagName === 'textarea' || tagName === 'title') {
      const closeTag = findCloseTag(html, tagName, closeIdx + 1);
      i = closeTag ? closeTag.end : len;
      continue;
    }

    if (tagName === 'link') {
      const rel = (attrVal('rel') ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
      const href = attrVal('href');
      if (rel === 'stylesheet') push(href, 'text/css');
      else if (ICON_LINK_RELS.has(rel)) push(href);
    } else if (tagName === 'img' || tagName === 'source') {
      push(attrVal('src'));
      const srcset = attrVal('srcset');
      if (srcset) {
        for (const candidate of parseSrcsetUrls(srcset)) push(candidate);
      }
    } else if (tagName === 'video') {
      push(attrVal('src'));
      push(attrVal('poster'));
    } else if (tagName === 'audio') {
      push(attrVal('src'));
    } else if (tagName === 'image') {
      push(attrVal('href'));
      push(attrVal('xlink:href'));
      push(attrVal('src'));
    }

    i = closeIdx + 1;
  }

  return refs;
}

export function hasHtmlLocalAssetRefs(html: string, absDir?: string): boolean {
  if (!html) return false;
  if (absDir !== undefined && (!absDir || !normalizeAbsolutePath(absDir))) return false;
  return collectHtmlRootRefs(html, true).length > 0;
}

export async function defaultFetchSiteFile(
  executorId: string,
  params: Parameters<SiteFileFetcher>[0],
): Promise<Uint8Array | null> {
  let fetched: Awaited<ReturnType<typeof api.fetchRemoteMedia>>;
  try {
    fetched = await api.fetchRemoteMedia(executorId, params.fetchUrl, {
      thumbnail: false,
      maxBytes: params.maxBytes,
      signal: params.signal,
    });
  } catch (error) {
    if (isFilePreviewOversizeRefusal(error)) throw new FilePreviewOversizeError();
    if (isFilePreviewGoneRefusal(error)) throw new FilePreviewGoneError();
    throw error;
  }
  try {
    params.signal.throwIfAborted();
    if (fetched.size > params.maxBytes) throw new FilePreviewOversizeError();
    const response = await fetch(fetched.url, { signal: params.signal });
    if (!response.ok) {
      if (response.status === 404 || response.status === 403 || response.status === 410) {
        throw new FilePreviewGoneError();
      }
      throw new Error(`HTTP ${response.status}`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    params.signal.throwIfAborted();
    if (bytes.byteLength > params.maxBytes) throw new FilePreviewOversizeError();
    return bytes;
  } finally {
    fetched.revoke?.();
  }
}

export async function bundleHtmlSiteForPreview(params: {
  html: string;
  baseDir: string;
  executorId: string;
  signal: AbortSignal;
  fetchFile?: SiteFileFetcher;
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxOutputChars?: number;
}): Promise<HtmlSiteBundleResult> {
  const {
    html,
    baseDir,
    executorId,
    signal,
    maxFiles = HTML_SITE_MAX_FILES,
    maxFileBytes = HTML_SITE_MAX_FILE_BYTES,
    maxTotalBytes = HTML_SITE_MAX_TOTAL_BYTES,
    maxOutputChars = HTML_SITE_MAX_OUTPUT_CHARS,
  } = params;
  const fetchFile: SiteFileFetcher =
    params.fetchFile ?? ((req) => defaultFetchSiteFile(executorId, req));

  const rootRefs = collectHtmlRootRefs(html);
  if (!baseDir || !normalizeAbsolutePath(baseDir) || rootRefs.length === 0) {
    return { html, bundledCount: 0, failedCount: 0, transientFailedCount: 0, skippedCount: 0 };
  }

  const decoder = new TextDecoder('utf-8');
  const loadedFiles = new Map<string, { bytes: Uint8Array; mimeType: string }>();
  const emittedAssets = new Set<string>();
  const skippedAssets = new Set<string>();
  const seen = new Set<string>();
  const queue: Array<{ relPath: string; mimeType: string; depth: number }> = [];
  let fetchedCount = 0;
  let totalBytes = 0;
  let reservedBytes = 0;
  let failedCount = 0;
  let transientFailedCount = 0;
  const budgetWaiters: Array<() => void> = [];

  const notifyBudgetWaiters = () => {
    while (budgetWaiters.length > 0) {
      budgetWaiters.shift()!();
    }
  };

  const waitForBudget = (): Promise<void> =>
    new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const onAbort = () => {
        const idx = budgetWaiters.indexOf(wake);
        if (idx >= 0) budgetWaiters.splice(idx, 1);
        resolve();
      };
      const wake = () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      budgetWaiters.push(wake);
      signal.addEventListener('abort', onAbort, { once: true });
    });

  const enqueue = (ref: ResolvedSiteAsset, depth: number) => {
    if (seen.has(ref.relPath)) return;
    seen.add(ref.relPath);
    if (fetchedCount + queue.length >= maxFiles) {
      skippedAssets.add(ref.relPath);
      return;
    }
    queue.push({ relPath: ref.relPath, mimeType: ref.mimeType, depth });
  };

  for (const ref of rootRefs) enqueue(ref, 0);

  const worker = async (): Promise<void> => {
    while (queue.length > 0) {
      if (signal.aborted) return;
      const desiredCap = Math.min(maxFileBytes, maxTotalBytes - totalBytes);
      if (desiredCap <= 0) {
        const item = queue.shift()!;
        skippedAssets.add(item.relPath);
        continue;
      }
      const availableBytes = maxTotalBytes - totalBytes - reservedBytes;
      if (availableBytes < desiredCap) {
        await waitForBudget();
        continue;
      }
      const item = queue.shift()!;
      const capBytes = desiredCap;
      const target = buildSiteAssetFetchUrl(baseDir, item.relPath, capBytes);
      if (!target) {
        failedCount += 1;
        continue;
      }
      fetchedCount += 1;
      reservedBytes += capBytes;
      let released = false;
      let bytes: Uint8Array | null = null;
      let failed = false;
      let fetchError: unknown = null;
      try {
        try {
          bytes = await fetchFile({
            relPath: item.relPath,
            absPath: target.absPath,
            fetchUrl: target.fetchUrl,
            maxBytes: capBytes,
            signal,
          });
        } catch (error) {
          failed = true;
          fetchError = error;
        }
        reservedBytes = Math.max(0, reservedBytes - capBytes);
        released = true;
        if (signal.aborted) return;
        if (failed) {
          if (
            fetchError instanceof FilePreviewOversizeError ||
            isFilePreviewOversizeRefusal(fetchError)
          ) {
            skippedAssets.add(item.relPath);
            continue;
          }
          failedCount += 1;
          if (
            !(fetchError instanceof FilePreviewGoneError || isFilePreviewGoneRefusal(fetchError))
          ) {
            transientFailedCount += 1;
          }
          continue;
        }
        if (!bytes) {
          failedCount += 1;
          continue;
        }
        if (bytes.byteLength > maxFileBytes || totalBytes + bytes.byteLength > maxTotalBytes) {
          skippedAssets.add(item.relPath);
          continue;
        }
        totalBytes += bytes.byteLength;
        loadedFiles.set(item.relPath, { bytes, mimeType: item.mimeType });

        if (item.mimeType === 'text/css' && item.depth < HTML_SITE_MAX_CSS_DEPTH) {
          const cssText = decoder.decode(bytes);
          const nested = collectCssRefs(cssText, item.relPath);
          for (const imp of nested.imports) enqueue(imp, item.depth + 1);
          for (const asset of nested.assets) enqueue(asset, item.depth + 1);
        } else if (item.mimeType === 'text/javascript' && item.depth < HTML_SITE_MAX_JS_DEPTH) {
          const jsText = decoder.decode(bytes);
          for (const dep of collectJsModuleRefs(jsText, item.relPath)) {
            enqueue(dep, item.depth + 1);
          }
        }
      } finally {
        if (!released) {
          reservedBytes = Math.max(0, reservedBytes - capBytes);
        }
        notifyBudgetWaiters();
      }
    }
  };

  while (queue.length > 0 && !signal.aborted) {
    const workers = Array.from(
      { length: Math.min(HTML_SITE_FETCH_CONCURRENCY, queue.length) },
      () => worker(),
    );
    await Promise.all(workers);
  }

  if (signal.aborted) {
    return { html, bundledCount: 0, failedCount: 0, transientFailedCount: 0, skippedCount: 0 };
  }

  const maxAddedChars = Math.max(0, maxOutputChars - html.length);
  let emittedAddedChars = 0;
  const consumeOutputBudget = (addedChars: number): boolean => {
    if (addedChars <= 0) return true;
    if (emittedAddedChars + addedChars > maxAddedChars) {
      return false;
    }
    emittedAddedChars += addedChars;
    return true;
  };
  const remainingOutputBudget = (): number => Math.max(0, maxAddedChars - emittedAddedChars);

  const dataUrlCache = new Map<string, string>();
  const getDataUrl = (relPath: string): string | null => {
    const cached = dataUrlCache.get(relPath);
    if (cached) return cached;
    const entry = loadedFiles.get(relPath);
    if (!entry) return null;
    const url = `data:${entry.mimeType};base64,${encodeBytesBase64(entry.bytes)}`;
    dataUrlCache.set(relPath, url);
    return url;
  };

  const rewriteCss = (
    cssText: string,
    fromRelPath: string,
    visiting: Set<string>,
    cssDepth = 0,
  ): string => {
    let out = '';
    let i = 0;
    const len = cssText.length;

    while (i < len) {
      const ch = cssText[i]!;
      if (ch === '/' && cssText[i + 1] === '*') {
        const end = cssText.indexOf('*/', i + 2);
        const nextPos = end >= 0 ? end + 2 : len;
        out += cssText.slice(i, nextPos);
        i = nextPos;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const start = i;
        i += 1;
        while (i < len && cssText[i] !== ch) {
          if (cssText[i] === '\\') i += 2;
          else i += 1;
        }
        i = Math.min(len, i + 1);
        out += cssText.slice(start, i);
        continue;
      }
      if (ch === '@' && /^@import\b/i.test(cssText.slice(i, i + 8))) {
        let pos = i + 7;
        while (pos < len && /\s/.test(cssText[pos]!)) pos += 1;
        let rawRef: string | null = null;
        if (cssText[pos] === '"' || cssText[pos] === "'") {
          const quote = cssText[pos]!;
          const start = pos;
          pos += 1;
          while (pos < len && cssText[pos] !== quote) {
            if (cssText[pos] === '\\') pos += 2;
            else pos += 1;
          }
          pos = Math.min(len, pos + 1);
          rawRef = decodeCssString(cssText.slice(start, pos));
        } else if (/^url\s*\(/i.test(cssText.slice(pos, pos + 12))) {
          const open = cssText.indexOf('(', pos);
          let p = open + 1;
          while (p < len && /\s/.test(cssText[p]!)) p += 1;
          if (cssText[p] === '"' || cssText[p] === "'") {
            const quote = cssText[p]!;
            const start = p;
            p += 1;
            while (p < len && cssText[p] !== quote) {
              if (cssText[p] === '\\') p += 2;
              else p += 1;
            }
            p = Math.min(len, p + 1);
            rawRef = decodeCssString(cssText.slice(start, p));
            while (p < len && /\s/.test(cssText[p]!)) p += 1;
            if (cssText[p] === ')') p += 1;
          } else {
            const close = cssText.indexOf(')', p);
            if (close >= 0) {
              rawRef = cssText.slice(p, close).trim();
              p = close + 1;
            }
          }
          pos = p;
        }
        const semi = cssText.indexOf(';', pos);
        if (rawRef && semi >= 0) {
          const media = cssText.slice(pos, semi).trim();
          const resolved = resolveSiteRelativeAssetPath(fromRelPath, rawRef);
          if (
            resolved &&
            resolved.mimeType === 'text/css' &&
            !visiting.has(resolved.relPath) &&
            cssDepth < HTML_SITE_MAX_CSS_DEPTH
          ) {
            const entry = loadedFiles.get(resolved.relPath);
            if (entry) {
              const rawNested = decoder.decode(entry.bytes);
              const originalImportLen = semi + 1 - i;
              const mediaWrapLen = media ? `@media ${media} {\n\n}`.length : 0;
              if (consumeOutputBudget(rawNested.length + mediaWrapLen - originalImportLen)) {
                emittedAssets.add(resolved.relPath);
                visiting.add(resolved.relPath);
                const nestedCss = rewriteCss(rawNested, resolved.relPath, visiting, cssDepth + 1);
                visiting.delete(resolved.relPath);
                const wrapped = media ? `@media ${media} {\n${nestedCss}\n}` : nestedCss;
                out += wrapped;
                i = semi + 1;
                continue;
              }
            }
          }
        }
      }
      if (
        (ch === 'u' || ch === 'U') &&
        /^url\s*\(/i.test(cssText.slice(i, i + 12)) &&
        (i === 0 || !/[a-zA-Z0-9_-]/.test(cssText[i - 1]!))
      ) {
        const open = cssText.indexOf('(', i);
        let pos = open + 1;
        while (pos < len && /\s/.test(cssText[pos]!)) pos += 1;
        let rawRef: string | null = null;
        let closePos = -1;
        if (cssText[pos] === '"' || cssText[pos] === "'") {
          const quote = cssText[pos]!;
          const start = pos;
          pos += 1;
          while (pos < len && cssText[pos] !== quote) {
            if (cssText[pos] === '\\') pos += 2;
            else pos += 1;
          }
          pos = Math.min(len, pos + 1);
          rawRef = decodeCssString(cssText.slice(start, pos));
          while (pos < len && /\s/.test(cssText[pos]!)) pos += 1;
          if (cssText[pos] === ')') closePos = pos;
        } else {
          const close = cssText.indexOf(')', pos);
          if (close >= 0) {
            rawRef = cssText.slice(pos, close).trim();
            closePos = close;
          }
        }
        if (rawRef && closePos >= 0) {
          const resolved = resolveSiteRelativeAssetPath(fromRelPath, rawRef);
          const dataUrl = resolved ? getDataUrl(resolved.relPath) : null;
          if (dataUrl) {
            const replacement = `url("${dataUrl}${resolved!.fragment}")`;
            const originalLen = closePos + 1 - i;
            if (consumeOutputBudget(replacement.length - originalLen)) {
              emittedAssets.add(resolved!.relPath);
              out += replacement;
              i = closePos + 1;
              continue;
            }
          }
        }
      }
      out += ch;
      i += 1;
    }
    return out;
  };

  const moduleUrlCache = new Map<string, { url: string; deps: Set<string> } | null>();
  const resolveModuleEntry = (
    relPath: string,
    visiting: Set<string>,
    depth = 0,
  ): { url: string; deps: Set<string> } | null => {
    if (moduleUrlCache.has(relPath)) return moduleUrlCache.get(relPath) ?? null;
    if (visiting.has(relPath) || depth > HTML_SITE_MAX_JS_DEPTH) return null;
    const entry = loadedFiles.get(relPath);
    if (!entry) return null;
    const budgetCap = Math.min(maxOutputChars, remainingOutputBudget() + 4096);
    if (entry.bytes.byteLength * 2 > budgetCap) return null;
    const decoded = decoder.decode(entry.bytes);
    const deps = new Set<string>([relPath]);
    let rewritten = decoded;
    let unresolvedLocalDep = false;
    if (mayContainLocalJsImports(decoded)) {
      visiting.add(relPath);
      let localChars = entry.bytes.byteLength;
      rewritten = rewriteEsModuleSpecifiers(decoded, (specifier, kind) => {
        const dep = resolveSiteRelativeAssetPath(relPath, specifier);
        if (!dep || dep.mimeType !== 'text/javascript') return null;
        const depEntry = resolveModuleEntry(dep.relPath, visiting, depth + 1);
        if (!depEntry || localChars + depEntry.url.length > budgetCap) {
          if (kind === 'static') {
            unresolvedLocalDep = true;
          }
          return null;
        }
        localChars += depEntry.url.length;
        for (const item of depEntry.deps) deps.add(item);
        return depEntry.url;
      });
      visiting.delete(relPath);
    }
    if (unresolvedLocalDep) {
      if (visiting.size === 0) moduleUrlCache.set(relPath, null);
      return null;
    }
    if (rewritten.length * 1.4 > budgetCap) {
      moduleUrlCache.set(relPath, null);
      return null;
    }
    const url = rewritten === decoded ? getDataUrl(relPath) : jsDataModuleUrl(rewritten);
    if (!url || url.length > maxOutputChars) {
      moduleUrlCache.set(relPath, null);
      return null;
    }
    const resolved = { url, deps };
    moduleUrlCache.set(relPath, resolved);
    return resolved;
  };

  const rewriteSrcset = (srcset: string): string => {
    const parts: string[] = [];
    let i = 0;
    const len = srcset.length;
    while (i < len) {
      while (i < len && /[\s,]/.test(srcset[i]!)) i += 1;
      if (i >= len) break;
      const urlStart = i;
      while (i < len && !/\s/.test(srcset[i]!)) {
        if (srcset[i] === ',' && !srcset.slice(urlStart, i).startsWith('data:')) break;
        i += 1;
      }
      const rawUrl = srcset.slice(urlStart, i);
      const descStart = i;
      while (i < len && srcset[i] !== ',') i += 1;
      const descriptor = srcset.slice(descStart, i).trim();
      const resolved = resolveSiteRelativeAssetPath('', rawUrl);
      const dataUrl = resolved ? getDataUrl(resolved.relPath) : null;
      const candidateUrl = dataUrl ? `${dataUrl}${resolved!.fragment}` : null;
      let finalUrl = rawUrl;
      if (candidateUrl && consumeOutputBudget(candidateUrl.length - rawUrl.length)) {
        emittedAssets.add(resolved!.relPath);
        finalUrl = candidateUrl;
      }
      parts.push(descriptor ? `${finalUrl} ${descriptor}` : finalUrl);
    }
    return parts.join(', ');
  };

  let out = '';
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      const nextPos = end >= 0 ? end + 3 : len;
      out += html.slice(lt, nextPos);
      i = nextPos;
      continue;
    }
    const openMatch = /^<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/.exec(html.slice(lt, lt + 64));
    if (!openMatch) {
      out += '<';
      i = lt + 1;
      continue;
    }
    const rawTagName = openMatch[1]!;
    const tagName = rawTagName.toLowerCase();
    const closeIdx = findTagClose(html, lt + openMatch[0].length);
    if (closeIdx < 0) {
      out += html.slice(lt);
      break;
    }
    const rawOpenTag = html.slice(lt, closeIdx + 1);
    const { attrs, selfClosing } = parseTagAttrs(html.slice(lt + openMatch[0].length, closeIdx));
    let changed = false;

    const rewriteAttrUrl = (lowerName: string, expectedMime?: string) => {
      const attr = attrs.find((a) => a.lowerName === lowerName);
      if (!attr || attr.value === null) return;
      const resolved = resolveSiteRelativeAssetPath('', attr.value);
      if (!resolved) return;
      if (expectedMime && resolved.mimeType !== expectedMime) return;
      const dataUrl = getDataUrl(resolved.relPath);
      if (!dataUrl) return;
      const replacement = `${dataUrl}${resolved.fragment}`;
      if (!consumeOutputBudget(replacement.length - attr.value.length)) return;
      emittedAssets.add(resolved.relPath);
      attr.value = replacement;
      changed = true;
    };

    const styleAttr = attrs.find((a) => a.lowerName === 'style');
    if (styleAttr && styleAttr.value !== null) {
      const rewrittenStyle = rewriteCss(styleAttr.value, '', new Set());
      if (rewrittenStyle !== styleAttr.value) {
        styleAttr.value = rewrittenStyle;
        changed = true;
      }
    }

    if (tagName === 'style') {
      const closeTag = findCloseTag(html, 'style', closeIdx + 1);
      const bodyEnd = closeTag ? closeTag.start : len;
      const body = html.slice(closeIdx + 1, bodyEnd);
      const rewrittenBody = sanitizeInlineStyleText(rewriteCss(body, '', new Set()));
      out += changed ? serializeTag(rawTagName, attrs, selfClosing) : rawOpenTag;
      out += rewrittenBody;
      if (closeTag) {
        out += html.slice(closeTag.start, closeTag.end);
        i = closeTag.end;
      } else {
        i = len;
      }
      continue;
    }

    if (tagName === 'script') {
      const srcAttr = attrs.find((a) => a.lowerName === 'src');
      const isExecutableJs = isExecutableJsScriptType(
        attrs.find((a) => a.lowerName === 'type')?.value ?? null,
      );
      const closeTag = findCloseTag(html, 'script', closeIdx + 1);
      const bodyEnd = closeTag ? closeTag.start : len;
      const body = html.slice(closeIdx + 1, bodyEnd);
      if (srcAttr && srcAttr.value !== null) {
        const resolved = resolveSiteRelativeAssetPath('', srcAttr.value);
        if (resolved && resolved.mimeType === 'text/javascript') {
          if (isExecutableJs) {
            const modEntry = resolveModuleEntry(resolved.relPath, new Set());
            if (modEntry && consumeOutputBudget(modEntry.url.length - srcAttr.value.length)) {
              for (const item of modEntry.deps) emittedAssets.add(item);
              srcAttr.value = modEntry.url;
              changed = true;
            }
          } else {
            const url = getDataUrl(resolved.relPath);
            if (url && consumeOutputBudget(url.length - srcAttr.value.length)) {
              emittedAssets.add(resolved.relPath);
              srcAttr.value = url;
              changed = true;
            }
          }
        }
        out += changed ? serializeTag(rawTagName, attrs, selfClosing) : rawOpenTag;
        out += body;
      } else if (isExecutableJs && mayContainLocalJsImports(body)) {
        const rewrittenBody = rewriteEsModuleSpecifiers(body, (specifier) => {
          const resolved = resolveSiteRelativeAssetPath('', specifier);
          if (!resolved || resolved.mimeType !== 'text/javascript') return null;
          const modEntry = resolveModuleEntry(resolved.relPath, new Set());
          if (!modEntry) return null;
          if (!consumeOutputBudget(modEntry.url.length - specifier.length)) return null;
          for (const item of modEntry.deps) emittedAssets.add(item);
          return modEntry.url;
        });
        out += changed ? serializeTag(rawTagName, attrs, selfClosing) : rawOpenTag;
        out += rewrittenBody;
      } else {
        out += changed ? serializeTag(rawTagName, attrs, selfClosing) : rawOpenTag;
        out += body;
      }
      if (closeTag) {
        out += html.slice(closeTag.start, closeTag.end);
        i = closeTag.end;
      } else {
        i = len;
      }
      continue;
    }

    if (tagName === 'textarea' || tagName === 'title') {
      const closeTag = findCloseTag(html, tagName, closeIdx + 1);
      const endPos = closeTag ? closeTag.end : len;
      out += html.slice(lt, endPos);
      i = endPos;
      continue;
    }

    if (tagName === 'link') {
      const rel = (attrs.find((a) => a.lowerName === 'rel')?.value ?? '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, ' ');
      const href = attrs.find((a) => a.lowerName === 'href')?.value;
      if (rel === 'stylesheet' && href) {
        const resolved = resolveSiteRelativeAssetPath('', href);
        const entry = resolved && resolved.mimeType === 'text/css' ? loadedFiles.get(resolved.relPath) : null;
        if (entry) {
          const rawCss = decoder.decode(entry.bytes);
          const media = attrs.find((a) => a.lowerName === 'media')?.value?.trim();
          const mediaWrapLen = media ? `@media ${media} {\n\n}`.length : 0;
          if (consumeOutputBudget(rawCss.length + 15 + mediaWrapLen - rawOpenTag.length)) {
            emittedAssets.add(resolved!.relPath);
            const rewritten = sanitizeInlineStyleText(
              rewriteCss(rawCss, resolved!.relPath, new Set([resolved!.relPath]), 0),
            );
            const styleBody = media ? `@media ${media} {\n${rewritten}\n}` : rewritten;
            out += `<style>${styleBody}</style>`;
            i = closeIdx + 1;
            continue;
          }
        }
      } else if (ICON_LINK_RELS.has(rel)) {
        rewriteAttrUrl('href');
      }
    } else if (tagName === 'img' || tagName === 'source') {
      rewriteAttrUrl('src');
      const srcsetAttr = attrs.find((a) => a.lowerName === 'srcset');
      if (srcsetAttr && srcsetAttr.value !== null) {
        const rewritten = rewriteSrcset(srcsetAttr.value);
        if (rewritten !== srcsetAttr.value) {
          srcsetAttr.value = rewritten;
          changed = true;
        }
      }
    } else if (tagName === 'video') {
      rewriteAttrUrl('src');
      rewriteAttrUrl('poster');
    } else if (tagName === 'audio') {
      rewriteAttrUrl('src');
    } else if (tagName === 'image') {
      rewriteAttrUrl('href');
      rewriteAttrUrl('xlink:href');
      rewriteAttrUrl('src');
    }

    out += changed ? serializeTag(rawTagName, attrs, selfClosing) : rawOpenTag;
    i = closeIdx + 1;
  }

  for (const relPath of loadedFiles.keys()) {
    if (!emittedAssets.has(relPath)) {
      skippedAssets.add(relPath);
    }
  }
  for (const relPath of emittedAssets) {
    skippedAssets.delete(relPath);
  }

  return {
    html: out,
    bundledCount: emittedAssets.size,
    failedCount,
    transientFailedCount,
    skippedCount: skippedAssets.size,
  };
}
