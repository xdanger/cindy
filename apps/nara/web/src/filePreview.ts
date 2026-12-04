/**
 * Opening a file a tool read or changed: which viewer it gets, and reading its text from the device.
 *
 * Bytes travel over the same `device-link:media:fetch` path as attachments and images, so the
 * device applies its own path policy and refuses anything over the preview limit before sending.
 */
import { HTML_PREVIEW_CSP, withHtmlPreviewCsp } from '@cindy/maker-shared/file-preview';
import { api } from './api';
import { extractFileExt } from './attachments';
import {
  applyBrowserDownloadSizeCap,
  resolveDesktopMediaTarget,
  type DesktopMediaContext,
} from './desktopMedia';
import { parseMediaExceedsMaxBytesError } from './net/browserMedia';

/** Larger files are offered as a download instead of being drawn in the page. */
export const FILE_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
/** Standalone offline HTML files (e.g. bundled interactive pages) can be several megabytes. */
export const HTML_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;
/** Markdown beyond this opens as source: laying out a huge document would stall the page. */
export const MARKDOWN_RENDER_MAX_CHARS = 400_000;

const BINARY_SNIFF_BYTES = 8_000;

const MARKDOWN_EXTS: ReadonlySet<string> = new Set(['.md', '.markdown', '.mdx']);
const HTML_EXTS: ReadonlySet<string> = new Set(['.html', '.htm']);

export function isHtmlFileName(fileName: string): boolean {
  return HTML_EXTS.has(extractFileExt(fileName).toLowerCase());
}

/** Formats that are never text, so they skip the fetch and go straight to a download. */
const BINARY_EXTS: ReadonlySet<string> = new Set([
  '.pdf', '.zip', '.gz', '.tgz', '.tar', '.tar.gz', '.bz2', '.xz', '.7z', '.rar',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.key', '.pages', '.numbers',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.class', '.jar', '.dmg', '.iso',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.sqlite', '.db', '.psd', '.heic', '.tiff',
]);

export interface FilePreviewTarget {
  /** `image` goes to the image viewer, `text` is read and drawn, `binary` can only be downloaded. */
  kind: 'image' | 'text' | 'binary';
  /** Device media URL for the file, without a size limit. */
  fetchUrl: string;
  fileName: string;
  /** Folder shown beside the name: relative to the task folder when inside it, absolute otherwise. */
  dir: string;
  /** Absolute folder of the file on the device; links inside a document resolve against it. */
  absDir: string;
  markdown: boolean;
  html?: boolean;
}

const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;

function parentDir(absPath: string): string {
  const cut = Math.max(absPath.lastIndexOf('/'), absPath.lastIndexOf('\\'));
  // A file directly under the root has the root as its folder, not none.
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
function toDevicePath(filePath: string, ctx: DesktopMediaContext): string {
  const onWindows = [ctx.workingDir, ctx.projectDir].some((dir) => dir && WINDOWS_DRIVE_RE.test(dir.trim()));
  const msys = onWindows ? /^\/([A-Za-z])\/(.*)$/.exec(filePath) : null;
  return msys ? `${msys[1]!.toUpperCase()}:\\${msys[2]!.replace(/\//g, '\\')}` : filePath;
}

/**
 * Resolves a tool's file path (absolute, `~/…`, or relative to the task folder) to what opening it
 * shows. Returns null when the device cannot be asked for that path, so the row offers no link.
 */
export function resolveFilePreviewTarget(
  filePath: string,
  ctx: DesktopMediaContext,
): FilePreviewTarget | null {
  const devicePath = toDevicePath(filePath, ctx);
  const resolved = resolveDesktopMediaTarget(devicePath, ctx, { kindHint: 'auto' });
  if (resolved.kind !== 'desktop-image' && resolved.kind !== 'desktop-file') return null;
  // An SSH task's files come through a route that serves media only, so only images can open.
  if (ctx.remoteHostId?.trim() && resolved.kind !== 'desktop-image') return null;

  let absPath = devicePath;
  try {
    absPath = new URL(resolved.fetchUrl).searchParams.get('path') ?? devicePath;
  } catch {
    // Keep the path as the tool gave it.
  }
  const ext = extractFileExt(resolved.fileName);
  const kind =
    resolved.kind === 'desktop-image'
      ? 'image'
      : resolved.mediaKind !== 'file' || BINARY_EXTS.has(ext)
        ? 'binary'
        : 'text';
  const absDir = parentDir(absPath);
  return {
    kind,
    fetchUrl: resolved.fetchUrl,
    fileName: resolved.fileName,
    dir: displayDir(absDir, ctx.workingDir),
    absDir,
    markdown: kind === 'text' && MARKDOWN_EXTS.has(ext),
    html: kind === 'text' && HTML_EXTS.has(ext),
  };
}

/**
 * Builds an HTML preview target from an already-resolved Desktop file URL (used by Markdown links).
 */
export function resolveHtmlPreviewTarget(
  fetchUrl: string,
  fileName: string,
  ctx: DesktopMediaContext,
): FilePreviewTarget | null {
  if (!isHtmlFileName(fileName) || ctx.remoteHostId?.trim()) return null;
  let absPath = '';
  try {
    absPath = new URL(fetchUrl).searchParams.get('path') ?? '';
  } catch {
    // Non-path URL still previews via fetchUrl without a directory subtitle.
  }
  const absDir = absPath ? parentDir(absPath) : '';
  return {
    kind: 'text',
    fetchUrl,
    fileName,
    dir: absDir ? displayDir(absDir, ctx.workingDir) : '',
    absDir,
    markdown: false,
    html: true,
  };
}

export type FilePreviewContent = { kind: 'text'; text: string } | { kind: 'binary' };
export type LoadedFilePreviewContent =
  | { kind: 'text'; text: string; bytes: Uint8Array; mimeType: string }
  | { kind: 'binary' };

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

/** The device words its size refusal differently by route; all of them mention the limit. */
function isOversizeRefusal(error: unknown): boolean {
  if (parseMediaExceedsMaxBytesError(error)) return true;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /TOO_LARGE|取件大小上限/.test(message);
}

/**
 * Reads the file once from the device, capped at the preview limit. Throws
 * `FilePreviewOversizeError` for a file over the limit and passes other failures through.
 */
export async function loadFilePreviewContent(
  executorId: string,
  fetchUrl: string,
  signal: AbortSignal,
  maxBytes = FILE_PREVIEW_MAX_BYTES,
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
    const decoded = decodeFilePreviewBytes(bytes);
    if (decoded.kind === 'binary') return decoded;
    return {
      kind: 'text',
      text: decoded.text,
      bytes,
      mimeType: fetched.mimeType || response.headers.get('content-type') || 'application/octet-stream',
    };
  } finally {
    fetched.revoke?.();
  }
}
