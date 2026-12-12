/**
 * Opening a file a tool read or changed: which viewer it gets, and reading its text from the device.
 *
 * Bytes travel over the same `device-link:media:fetch` path as attachments and images, so the
 * device applies its own path policy and refuses anything over the preview limit before sending.
 */
import { HTML_PREVIEW_CSP, withHtmlPreviewCsp } from '@cindy/maker-shared/file-preview';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { api } from './api';
import { extractFileExt } from './attachments';
import {
  applyBrowserDownloadSizeCap,
  resolveDesktopMediaTarget,
  type DesktopMediaContext,
} from './desktopMedia';
import { parseMediaExceedsMaxBytesError } from './net/browserMedia';
import type { NaraRoute } from './router';
import { getThreadTabsState, type ThreadFeatureTab, type ThreadTabsMap } from './threadTabs';

/** Larger files are offered as a download instead of being drawn in the page. */
export const FILE_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
/** Standalone offline HTML files (e.g. bundled interactive pages) can be several megabytes. */
export const HTML_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;
export const PDF_PREVIEW_MAX_BYTES = 30 * 1024 * 1024;
export const XLSX_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;
export const MODEL_PREVIEW_MAX_BYTES = 50 * 1024 * 1024;
/** Markdown beyond this opens as source: laying out a huge document would stall the page. */
export const MARKDOWN_RENDER_MAX_CHARS = 400_000;

const BINARY_SNIFF_BYTES = 8_000;
const PDF_HEADER_SNIFF_BYTES = 1_024;

const MARKDOWN_EXTS: ReadonlySet<string> = new Set(['.md', '.markdown', '.mdx']);
const HTML_EXTS: ReadonlySet<string> = new Set(['.html', '.htm']);
const PDF_EXTS: ReadonlySet<string> = new Set(['.pdf']);
const XLSX_EXTS: ReadonlySet<string> = new Set(['.xlsx']);
const LEGACY_XLS_EXTS: ReadonlySet<string> = new Set(['.xls']);
const MODEL_EXTS: ReadonlySet<string> = new Set(['.glb', '.gltf']);

export function isDrawioFileName(fileName: string): boolean {
  const lower = fileName.trim().toLowerCase();
  return lower.endsWith('.drawio') || lower.endsWith('.drawio.xml') || lower.endsWith('.dio');
}

export function isLegacyXlsFileName(fileName: string): boolean {
  return LEGACY_XLS_EXTS.has(extractFileExt(fileName));
}

export function isModelFileName(fileName: string): boolean {
  return MODEL_EXTS.has(extractFileExt(fileName));
}

export function isTextualModelFileName(fileName: string): boolean {
  return extractFileExt(fileName) === '.gltf';
}

/** Formats that are never previewed inline, so they skip the fetch and go straight to a download. */
const BINARY_EXTS: ReadonlySet<string> = new Set([
  '.zip', '.gz', '.tgz', '.tar', '.tar.gz', '.bz2', '.xz', '.7z', '.rar',
  '.doc', '.docx', '.xls', '.ppt', '.pptx', '.key', '.pages', '.numbers',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.class', '.jar', '.dmg', '.iso',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.sqlite', '.db', '.psd', '.heic', '.tiff',
  '.usdz', '.fbx', '.stl',
]);

export type FilePreviewKind = 'image' | 'text' | 'pdf' | 'xlsx' | 'drawio' | 'model' | 'binary';

export function classifyFilePreviewKind(
  fileName: string,
  mediaKind: 'video' | 'audio' | 'file' = 'file',
): Exclude<FilePreviewKind, 'image'> {
  if (mediaKind !== 'file') return 'binary';
  if (isDrawioFileName(fileName)) return 'drawio';
  const ext = extractFileExt(fileName);
  if (PDF_EXTS.has(ext)) return 'pdf';
  if (XLSX_EXTS.has(ext)) return 'xlsx';
  if (MODEL_EXTS.has(ext)) return 'model';
  if (BINARY_EXTS.has(ext)) return 'binary';
  return 'text';
}

export interface FilePreviewTarget {
  kind: FilePreviewKind;
  /** Device media URL for the file, without a size limit. */
  fetchUrl: string;
  fileName: string;
  /** Folder shown beside the name: relative to the task folder when inside it, absolute otherwise. */
  dir: string;
  /** Absolute folder of the file on the device; links inside a document resolve against it. */
  absDir: string;
  markdown: boolean;
  html?: boolean;
  line?: number;
}

const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;

function parentDir(absPath: string): string {
  const cut = Math.max(absPath.lastIndexOf('/'), absPath.lastIndexOf('\\'));
  if (cut === 2 && WINDOWS_DRIVE_RE.test(absPath)) return absPath.slice(0, 3);
  return cut > 0 ? absPath.slice(0, cut) : absPath.slice(0, cut + 1);
}

function displayDir(absDir: string, workingDir?: string | null): string {
  const parent = absDir.replace(/\\/g, '/');
  const base = workingDir?.trim().replace(/\\/g, '/').replace(/\/+$/, '') ?? '';
  if (base && parent === base) return '';
  if (base && parent.startsWith(`${base}/`)) return parent.slice(base.length + 1);
  return parent;
}

/**
 * On a Windows device a tool can name `E:\\work\\a.md` as `/e/work/a.md`. Desktop converts that on
 * the device for its own viewer; the media channel does not, so it is converted here.
 */
export function toDevicePath(filePath: string, ctx: DesktopMediaContext): string {
  const onWindows = [ctx.workingDir, ctx.projectDir].some((dir) => dir && WINDOWS_DRIVE_RE.test(dir.trim()));
  const msys = onWindows ? /^\/([A-Za-z])\/(.*)$/.exec(filePath) : null;
  return msys ? `${msys[1]!.toUpperCase()}:\\${msys[2]!.replace(/\//g, '\\')}` : filePath;
}

function targetFor(
  fetchUrl: string,
  fileName: string,
  kind: FilePreviewTarget['kind'],
  ctx: DesktopMediaContext,
  line?: number,
): FilePreviewTarget {
  let absPath = '';
  try {
    absPath = new URL(fetchUrl).searchParams.get('path') ?? '';
  } catch {
    // A file with no device path still opens from its URL, without a folder beside its name.
  }
  const ext = extractFileExt(fileName);
  const absDir = absPath ? parentDir(absPath) : '';
  return {
    kind,
    fetchUrl,
    fileName,
    dir: absDir ? displayDir(absDir, ctx.workingDir) : '',
    absDir,
    markdown: kind === 'text' && MARKDOWN_EXTS.has(ext),
    html: kind === 'text' && HTML_EXTS.has(ext),
    ...((kind === 'text' || kind === 'drawio' || (kind === 'model' && isTextualModelFileName(fileName))) &&
    line !== undefined
      ? { line }
      : {}),
  };
}

/**
 * Resolves a tool's file path (absolute, `~/…`, or relative to the task folder) to what opening it
 * shows. Returns null when the device cannot be asked for that path, so the row offers no link.
 */
export function resolveFilePreviewTarget(
  filePath: string,
  ctx: DesktopMediaContext,
): FilePreviewTarget | null {
  const resolved = resolveDesktopMediaTarget(toDevicePath(filePath, ctx), ctx, { kindHint: 'auto' });
  if (resolved.kind !== 'desktop-image' && resolved.kind !== 'desktop-file') return null;
  // An SSH task's files come through a route that serves media only, so only images can open.
  if (ctx.remoteHostId?.trim() && resolved.kind !== 'desktop-image') return null;
  if (resolved.kind === 'desktop-image') return targetFor(resolved.fetchUrl, resolved.fileName, 'image', ctx);
  return resolveLinkedFilePreviewTarget(resolved, ctx);
}

/**
 * The same for a file a Markdown link already resolved to. Every such file opens in the viewer:
 * text is drawn, anything else is offered there as a download.
 */
export function resolveLinkedFilePreviewTarget(
  resolved: { fetchUrl: string; fileName: string; mediaKind?: 'video' | 'audio' | 'file'; line?: number },
  ctx: DesktopMediaContext,
): FilePreviewTarget | null {
  if (ctx.remoteHostId?.trim()) return null;
  const kind = classifyFilePreviewKind(resolved.fileName, resolved.mediaKind ?? 'file');
  return targetFor(resolved.fetchUrl, resolved.fileName, kind, ctx, resolved.line);
}

const FILE_TAB_PREFIX = 'file:';

/** A short stable name for a string (cyrb53), so the same file always gets the same tab. */
function shortHash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * The thread tab that shows this file. Opening the same file again finds the same tab.
 *
 * The tab's id goes into the page URL, which the server that hosts Nara sees, so it only names the
 * file by a hash. Where the file is stays with the tab in this browser.
 */
export function fileTabForTarget(target: FilePreviewTarget, openedAt?: number): ThreadFeatureTab {
  return {
    id: `${FILE_TAB_PREFIX}${shortHash(target.fetchUrl)}`,
    kind: 'file',
    title: target.fileName,
    params: {
      url: target.fetchUrl,
      name: target.fileName,
      kind: target.kind,
      ...(target.line !== undefined ? { line: String(target.line) } : {}),
      ...(openedAt !== undefined ? { opened: String(openedAt) } : {}),
    },
  };
}

export function fileTabLine(tab: ThreadFeatureTab | null | undefined): number | undefined {
  return tab?.kind === 'file' ? parseFileLine(tab.params?.line) : undefined;
}

export function parseFileLine(raw: string | null | undefined): number | undefined {
  return raw && /^[1-9]\d{0,6}$/.test(raw) ? Number(raw) : undefined;
}

export function withRememberedFileLine(route: NaraRoute, tabs: ThreadTabsMap): NaraRoute {
  if (route.kind !== 'threads' && route.kind !== 'buddy') return route;
  if (!route.threadId || !route.tabId || route.line !== undefined) return route;
  const line = fileTabLine(getThreadTabsState(tabs, route.threadId).tabs.find((t) => t.id === route.tabId));
  return line === undefined ? route : { ...route, line };
}

export function withFileTabLine(tab: ThreadFeatureTab, line: number | undefined): ThreadFeatureTab {
  const { line: _previous, ...params } = tab.params ?? {};
  return { ...tab, params: line !== undefined ? { ...params, line: String(line) } : params };
}

const FILE_TAB_KINDS: ReadonlySet<string> = new Set(['text', 'pdf', 'xlsx', 'drawio', 'model', 'binary']);

/** The file a `file` tab shows, or null for a tab that does not say where its file is. */
export function resolveFileTabTarget(tab: ThreadFeatureTab, ctx: DesktopMediaContext): FilePreviewTarget | null {
  const { url, name, kind } = tab.params ?? {};
  if (tab.kind !== 'file' || !url || !name || !kind || !FILE_TAB_KINDS.has(kind)) {
    return null;
  }
  if (ctx.remoteHostId?.trim()) return null;
  let resolvedKind = kind as Exclude<FilePreviewKind, 'image'>;
  if (resolvedKind === 'binary' || resolvedKind === 'text') {
    const inferred = classifyFilePreviewKind(name);
    if (
      (resolvedKind === 'binary' && (inferred === 'pdf' || inferred === 'xlsx' || inferred === 'model')) ||
      (resolvedKind === 'text' && (inferred === 'drawio' || inferred === 'model'))
    ) {
      resolvedKind = inferred;
    }
  }
  return targetFor(url, name, resolvedKind, ctx, fileTabLine(tab));
}

/** How a text file is drawn when it is not shown as plain source. */
export type FilePreviewRendering = 'markdown' | 'html' | 'table' | 'drawio' | null;

const TABLE_DELIMITERS: Readonly<Record<string, string>> = { '.csv': ',', '.tsv': '\t', '.tab': '\t' };

/** The cell separator of a delimited-text file, or null for any other file. */
export function tableDelimiterFor(fileName: string): string | null {
  return TABLE_DELIMITERS[extractFileExt(fileName)] ?? null;
}

export type FilePreviewContent = { kind: 'text'; text: string } | { kind: 'binary' };
export type LoadedFilePreviewContent =
  | { kind: 'text'; text: string; bytes: Uint8Array; mimeType: string }
  | { kind: 'pdf'; blob: Blob; size: number; mimeType: string; fingerprint: string }
  | { kind: 'bytes'; bytes: Uint8Array; mimeType: string; fingerprint: string }
  | { kind: 'binary' };

function startsWithPdfHeader(bytes: Uint8Array): boolean {
  let i = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    i = 3;
  }
  while (
    i < bytes.length &&
    (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)
  ) {
    i += 1;
  }
  return (
    i + 7 < bytes.length &&
    bytes[i] === 0x25 &&
    bytes[i + 1] === 0x50 &&
    bytes[i + 2] === 0x44 &&
    bytes[i + 3] === 0x46 &&
    bytes[i + 4] === 0x2d &&
    bytes[i + 5]! >= 0x30 &&
    bytes[i + 5]! <= 0x39 &&
    bytes[i + 6] === 0x2e &&
    bytes[i + 7]! >= 0x30 &&
    bytes[i + 7]! <= 0x39
  );
}

function hasPdfEof(bytes: Uint8Array): boolean {
  const start = Math.max(0, bytes.length - PDF_HEADER_SNIFF_BYTES);
  const tail = new TextDecoder('latin1').decode(bytes.subarray(start));
  return tail.includes('%%EOF');
}

async function fingerprintBytes(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle?.digest) {
    try {
      const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    } catch {
      return bytesToHex(sha256(bytes));
    }
  }
  return bytesToHex(sha256(bytes));
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function buildHtmlPreviewBridgeScript(bridgeToken?: string): string {
  // Post to `parent.parent` (the Nara host window above the outer CSP navigation-fence frame).
  const keyBridge = bridgeToken
    ? `var T=${JSON.stringify(bridgeToken)},H=(window.parent&&window.parent.parent)||window.parent,S='a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';window.addEventListener('keydown',function(e){if(e.key==='Escape'&&!e.defaultPrevented){H.postMessage({__naraHtmlPreview:T,key:'Escape'},'*');return;}if(e.key!=='Tab'||e.defaultPrevented)return;var list=Array.prototype.slice.call(document.querySelectorAll(S)).filter(function(el){return el.offsetParent!==null||el===document.activeElement;});var active=document.activeElement;if(list.length===0){e.preventDefault();H.postMessage({__naraHtmlPreview:T,key:'Tab',shiftKey:e.shiftKey},'*');return;}if(e.shiftKey&&(active===list[0]||active===document.body||active===document.documentElement)){e.preventDefault();H.postMessage({__naraHtmlPreview:T,key:'Tab',shiftKey:true},'*');}else if(!e.shiftKey&&active===list[list.length-1]){e.preventDefault();H.postMessage({__naraHtmlPreview:T,key:'Tab',shiftKey:false},'*');}});`
    : '';
  // Intercept `#fragment` link clicks inside srcdoc and update `location.hash` directly so
  // CSS `:target`, `hashchange` listeners, and scrolling all work on `about:srcdoc#...` without
  // resolving relative links against the parent Nara page URL when `base-uri 'none'` forbids `<base>`.
  const hashBridge =
    `document.addEventListener('click',function(e){if(e.defaultPrevented)return;var a=e.target&&e.target.closest?e.target.closest('a[href^="#"]'):null;if(!a)return;var href=a.getAttribute('href');if(!href||href[0]!=='#')return;e.preventDefault();var raw=href.slice(1);if(!raw){if(location.hash)location.hash='';window.scrollTo(0,0);return;}if(location.hash!==href){location.hash=href;return;}var id=raw;try{id=decodeURIComponent(raw);}catch(_){}var target=document.getElementById(id)||document.getElementsByName(id)[0];if(target&&target.scrollIntoView)target.scrollIntoView({block:'start'});});`;
  return `<script>(function(){${hashBridge}${keyBridge}})();</script>`;
}

/**
 * Prepares an HTML document for rendering inside a sandboxed `iframe[srcdoc]`:
 * 1. Prepends the shared `HTML_PREVIEW_CSP` + parser-first device/WebRTC guard from
 *    `@cindy/maker-shared/file-preview` before any author content (preserving a leading BOM),
 *    blocking external subresources, fetch/XHR, forms, workers, iframes, and base-uri hijacking
 *    while preserving inline interactivity.
 * 2. Injects a minimal script immediately after the guard to keep `#fragment` links updating
 *    `location.hash` in-document (`:target` + `hashchange`) and (when `bridgeToken` is provided)
 *    forward `Escape` and boundary `Tab` keys to the parent modal.
 * 3. Wraps the inner preview inside an outer `srcdoc` navigation fence carrying `frame-src 'none'`
 *    (`HTML_PREVIEW_CSP`), so browser CSP blocks any attempt by author script to exfiltrate file
 *    contents via `location.href = 'https://...'` before any network request leaves the browser.
 */
export function prepareHtmlPreviewSrcDoc(html: string, bridgeToken?: string): string {
  const hasBom = html.charCodeAt(0) === 0xfeff;
  const body = hasBom ? html.slice(1) : html;
  const bridge = buildHtmlPreviewBridgeScript(bridgeToken);
  const innerDoc = withHtmlPreviewCsp(`${hasBom ? '\uFEFF' : ''}${bridge}${body}`);
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}"><style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;display:block;overflow:hidden}</style><iframe sandbox="allow-scripts allow-pointer-lock allow-downloads" referrerpolicy="no-referrer" srcdoc="${escapeHtmlAttr(innerDoc)}"></iframe>`;
}

/** Turns fetched bytes into text, or reports that they are not text. */
export function decodeFilePreviewBytes(bytes: Uint8Array): FilePreviewContent {
  // UTF-16 text is full of zero bytes, so its byte-order mark is checked before the binary sniff.
  const utf16 =
    bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : null;
  if (utf16) return { kind: 'text', text: new TextDecoder(utf16).decode(bytes) };
  const sniffEnd = Math.min(bytes.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < sniffEnd; i += 1) {
    if (bytes[i] === 0) return { kind: 'binary' };
  }
  return { kind: 'text', text: new TextDecoder('utf-8').decode(bytes) };
}

export class FilePreviewOversizeError extends Error {
  constructor() {
    super('FILE_PREVIEW_OVERSIZE');
    this.name = 'FilePreviewOversizeError';
  }
}

/** The device says the file is not there, or not to be had: nothing a later try would change. */
export class FilePreviewGoneError extends Error {
  constructor() {
    super('FILE_PREVIEW_GONE');
    this.name = 'FilePreviewGoneError';
  }
}

/**
 * The device's own words for a file that is missing or that it will not hand over. Anything else
 * (a dropped connection, a timeout) may pass, and is not taken for this.
 */
function isGoneRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /\[MEDIA_SOURCE_MISSING\]|\[PERMISSION_DENIED\]|不存在或不可读|已阻止远程取件/.test(message);
}

/** The device words its size refusal differently by route; all of them mention the limit. */
function isOversizeRefusal(error: unknown): boolean {
  if (parseMediaExceedsMaxBytesError(error)) return true;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /TOO_LARGE|取件大小上限/.test(message);
}

/**
 * Reads the file once from the device, capped at the preview limit. Throws
 * `FilePreviewOversizeError` for a file over the limit, `FilePreviewGoneError` for one the device
 * says is missing or withheld, and passes other failures through.
 */
export async function loadFilePreviewContent(
  executorId: string,
  fetchUrl: string,
  signal: AbortSignal,
  maxBytes = FILE_PREVIEW_MAX_BYTES,
  options?: { expectPdf?: boolean; expectBytes?: boolean },
): Promise<LoadedFilePreviewContent> {
  let fetched: Awaited<ReturnType<typeof api.fetchRemoteMedia>>;
  try {
    fetched = await api.fetchRemoteMedia(
      executorId,
      applyBrowserDownloadSizeCap(fetchUrl, maxBytes),
      { thumbnail: false, maxBytes, signal },
    );
  } catch (error) {
    if (isOversizeRefusal(error)) throw new FilePreviewOversizeError();
    if (isGoneRefusal(error)) throw new FilePreviewGoneError();
    throw error;
  }
  try {
    signal.throwIfAborted();
    if (fetched.size > maxBytes) throw new FilePreviewOversizeError();
    const response = await fetch(fetched.url, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    signal.throwIfAborted();
    if (bytes.length > maxBytes) throw new FilePreviewOversizeError();
    const rawMime = fetched.mimeType || response.headers.get('content-type') || 'application/octet-stream';
    if (options?.expectBytes) {
      const fingerprint = await fingerprintBytes(bytes);
      signal.throwIfAborted();
      return {
        kind: 'bytes',
        bytes,
        mimeType: rawMime,
        fingerprint,
      };
    }
    const isPdfMime = rawMime.toLowerCase().split(';')[0]!.trim() === 'application/pdf';
    if (options?.expectPdf || isPdfMime) {
      const fingerprint = await fingerprintBytes(bytes);
      signal.throwIfAborted();
      return {
        kind: 'pdf',
        blob: new Blob([bytes], { type: 'application/pdf' }),
        size: bytes.length,
        mimeType: 'application/pdf',
        fingerprint,
      };
    }
    const decoded = decodeFilePreviewBytes(bytes);
    if (startsWithPdfHeader(bytes) && (decoded.kind === 'binary' || hasPdfEof(bytes))) {
      const fingerprint = await fingerprintBytes(bytes);
      signal.throwIfAborted();
      return {
        kind: 'pdf',
        blob: new Blob([bytes], { type: 'application/pdf' }),
        size: bytes.length,
        mimeType: 'application/pdf',
        fingerprint,
      };
    }
    if (decoded.kind === 'binary') return decoded;
    return {
      kind: 'text',
      text: decoded.text,
      bytes,
      mimeType: rawMime,
    };
  } finally {
    fetched.revoke?.();
  }
}
