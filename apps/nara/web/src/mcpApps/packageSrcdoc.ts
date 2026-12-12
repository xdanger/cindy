import {
  CINDY_COMPOSER_ATTACHMENT_SDK_PATH,
  CINDY_VIEW_STATE_REACT_SDK_PATH,
  CINDY_VIEW_STATE_SDK_PATH,
  decodeAssetPath,
  HOST_APP_SDK_PATH,
  pluginAssetType,
} from '@cindy/maker-shared/mcp-apps';
import type { BrowserViewPackage } from './viewPackage';

const PACKAGE_ASSET_PREFIX = '/__cindy/assets/';

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'new',
  'yield',
  'await',
  'else',
  'do',
]);

const EXPORT_NON_REEXPORT_KEYWORDS = new Set([
  'const',
  'let',
  'var',
  'function',
  'class',
  'async',
  'default',
]);

const CLASSIC_SCRIPT_TYPES = new Set([
  '',
  'text/javascript',
  'application/javascript',
  'application/ecmascript',
  'text/ecmascript',
  'text/javascript1.0',
  'text/javascript1.1',
  'text/javascript1.2',
  'text/javascript1.3',
  'text/javascript1.4',
  'text/javascript1.5',
  'text/jscript',
  'text/livescript',
  'text/x-ecmascript',
  'text/x-javascript',
  'application/x-ecmascript',
  'application/x-javascript',
]);

export interface PackageSdkFlags {
  hasSdk: boolean;
  hasViewState: boolean;
  hasComposer: boolean;
}

export interface RewrittenPackageEntry {
  html: string;
  usesScriptData: boolean;
  usesFontData: boolean;
  fetchShimScript: string;
}

export function encodeBytesBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let part = '';
    for (let j = 0; j < slice.length; j += 1) {
      part += String.fromCharCode(slice[j]!);
    }
    binary += part;
  }
  return btoa(binary);
}

export function encodeUtf8Base64(text: string): string {
  return encodeBytesBase64(new TextEncoder().encode(text));
}

export function jsDataModuleUrl(source: string): string {
  return `data:text/javascript;base64,${encodeUtf8Base64(source)}`;
}

function encodePathSegments(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function sanitizeInlineStyleText(cssText: string): string {
  return cssText.replace(/<(?=\/style(?:[\t\n\f\r />]|$))/gi, '\\3c ');
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)));
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

export function resolvePackageAssetPath(
  baseFilePath: string,
  rawRef: string,
  availableFiles: ReadonlySet<string>,
): string | null {
  const trimmed = rawRef.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null;
  const clean = trimmed.split(/[?#]/, 1)[0]?.trim() ?? '';
  if (!clean) return null;

  if (clean.startsWith(PACKAGE_ASSET_PREFIX)) {
    const rest = clean.slice(PACKAGE_ASSET_PREFIX.length);
    const decoded = decodeAssetPath(rest);
    return decoded && availableFiles.has(decoded) ? decoded : null;
  }

  if (clean.startsWith('/')) {
    const decoded = decodeAssetPath(clean.replace(/^\/+/, ''));
    return decoded && availableFiles.has(decoded) ? decoded : null;
  }

  try {
    const baseUrl = `https://pkg.cindy.invalid/${encodePathSegments(baseFilePath)}`;
    const resolved = new URL(clean, baseUrl);
    if (resolved.origin !== 'https://pkg.cindy.invalid') return null;
    const rawPath = resolved.pathname.replace(/^\/+/, '');
    const decoded = decodeAssetPath(rawPath);
    return decoded && availableFiles.has(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

interface JsToken {
  kind: 'ident' | 'string' | 'punct' | 'other';
  value: string;
  start: number;
  end: number;
}

function decodeJsStringLiteral(raw: string): string {
  const quote = raw[0];
  let out = '';
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i]!;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length - 1) break;
    const esc = raw[i]!;
    if (esc === 'n') out += '\n';
    else if (esc === 'r') out += '\r';
    else if (esc === 't') out += '\t';
    else if (esc === 'b') out += '\b';
    else if (esc === 'f') out += '\f';
    else if (esc === 'v') out += '\v';
    else if (esc === '0') out += '\0';
    else if (esc === '\n' || esc === '\r') {
      if (esc === '\r' && raw[i + 1] === '\n') i += 1;
    } else if (esc === 'x' && /^[0-9a-fA-F]{2}$/.test(raw.slice(i + 1, i + 3))) {
      out += String.fromCharCode(parseInt(raw.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (esc === 'u') {
      if (raw[i + 1] === '{') {
        const endBrace = raw.indexOf('}', i + 2);
        const hex = endBrace > i + 2 ? raw.slice(i + 2, endBrace) : '';
        if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
          out += String.fromCodePoint(parseInt(hex, 16));
          i = endBrace;
        } else {
          out += esc;
        }
      } else if (/^[0-9a-fA-F]{4}$/.test(raw.slice(i + 1, i + 5))) {
        out += String.fromCharCode(parseInt(raw.slice(i + 1, i + 5), 16));
        i += 4;
      } else {
        out += esc;
      }
    } else if (esc === quote || esc === '\\' || esc === "'" || esc === '"') {
      out += esc;
    } else {
      out += esc;
    }
  }
  return out;
}

function isIdentStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code > 127
  );
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function tokenizeJs(source: string): JsToken[] {
  const tokens: JsToken[] = [];
  const templateBraceDepths: number[] = [];
  let braceDepth = 0;
  let canStartRegex = true;
  let i = 0;
  const len = source.length;

  const scanTemplateChunk = (startIdx: number) => {
    let pos = startIdx;
    while (pos < len) {
      const ch = source[pos]!;
      if (ch === '\\') {
        pos += 2;
        continue;
      }
      if (ch === '`') {
        tokens.push({ kind: 'other', value: '`', start: startIdx, end: pos + 1 });
        canStartRegex = false;
        return pos + 1;
      }
      if (ch === '$' && source[pos + 1] === '{') {
        templateBraceDepths.push(braceDepth);
        braceDepth += 1;
        tokens.push({ kind: 'punct', value: '${', start: pos, end: pos + 2 });
        canStartRegex = true;
        return pos + 2;
      }
      pos += 1;
    }
    return len;
  };

  while (i < len) {
    const ch = source[i]!;
    const code = source.charCodeAt(i);

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      i += 1;
      continue;
    }

    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n' && source[i] !== '\r') i += 1;
      continue;
    }

    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i + 1 < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i = Math.min(len, i + 2);
      continue;
    }

    if (ch === '"' || ch === "'") {
      const start = i;
      i += 1;
      while (i < len && source[i] !== ch) {
        if (source[i] === '\\') i += 2;
        else i += 1;
      }
      i = Math.min(len, i + 1);
      tokens.push({ kind: 'string', value: source.slice(start, i), start, end: i });
      canStartRegex = false;
      continue;
    }

    if (ch === '`') {
      i = scanTemplateChunk(i + 1);
      continue;
    }

    if (ch === '/' && canStartRegex) {
      const start = i;
      i += 1;
      let inClass = false;
      while (i < len) {
        const cur = source[i]!;
        if (cur === '\\') {
          i += 2;
          continue;
        }
        if (cur === '[') inClass = true;
        else if (cur === ']') inClass = false;
        else if (cur === '/' && !inClass) {
          i += 1;
          while (i < len && isIdentPart(source.charCodeAt(i))) i += 1;
          break;
        } else if (cur === '\n' || cur === '\r') {
          break;
        }
        i += 1;
      }
      tokens.push({ kind: 'other', value: source.slice(start, i), start, end: i });
      canStartRegex = false;
      continue;
    }

    if (isIdentStart(code)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(source.charCodeAt(i))) i += 1;
      const value = source.slice(start, i);
      tokens.push({ kind: 'ident', value, start, end: i });
      canStartRegex = REGEX_PRECEDING_KEYWORDS.has(value);
      continue;
    }

    if (code >= 48 && code <= 57) {
      const start = i;
      i += 1;
      while (i < len && /[0-9a-fA-FxXoObBn._eE]/.test(source[i]!)) {
        if ((source[i] === 'e' || source[i] === 'E') && (source[i + 1] === '+' || source[i + 1] === '-')) {
          i += 2;
        } else {
          i += 1;
        }
      }
      tokens.push({ kind: 'other', value: source.slice(start, i), start, end: i });
      canStartRegex = false;
      continue;
    }

    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      if (templateBraceDepths.length > 0 && templateBraceDepths[templateBraceDepths.length - 1] === braceDepth) {
        templateBraceDepths.pop();
        i = scanTemplateChunk(i + 1);
        continue;
      }
      tokens.push({ kind: 'punct', value: '}', start: i, end: i + 1 });
      canStartRegex = true;
      i += 1;
      continue;
    }

    if (ch === '{') {
      braceDepth += 1;
      tokens.push({ kind: 'punct', value: '{', start: i, end: i + 1 });
      canStartRegex = true;
      i += 1;
      continue;
    }

    const two = source.slice(i, i + 2);
    if (two === '++' || two === '--') {
      tokens.push({ kind: 'punct', value: two, start: i, end: i + 2 });
      canStartRegex = false;
      i += 2;
      continue;
    }
    if (two === '=>') {
      tokens.push({ kind: 'punct', value: two, start: i, end: i + 2 });
      canStartRegex = true;
      i += 2;
      continue;
    }

    tokens.push({ kind: 'punct', value: ch, start: i, end: i + 1 });
    canStartRegex = ch !== ')' && ch !== ']';
    i += 1;
  }

  return tokens;
}

export function rewriteEsModuleSpecifiers(
  source: string,
  resolve: (specifier: string) => string | null,
): string {
  const tokens = tokenizeJs(source);
  const edits: Array<{ start: number; end: number; replacement: string }> = [];

  const maybeEditString = (token: JsToken | undefined) => {
    if (!token || token.kind !== 'string') return;
    const decoded = decodeJsStringLiteral(token.value);
    const rewritten = resolve(decoded);
    if (rewritten !== null && rewritten !== decoded) {
      edits.push({ start: token.start, end: token.end, replacement: JSON.stringify(rewritten) });
    }
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind !== 'ident') continue;
    const prev = i > 0 ? tokens[i - 1] : undefined;
    if (prev && prev.kind === 'punct' && prev.value === '.') continue;

    if (token.value === 'import') {
      const next = tokens[i + 1];
      if (!next) continue;

      if (next.kind === 'string') {
        maybeEditString(next);
        i += 1;
        continue;
      }

      if (next.kind === 'punct' && next.value === '(') {
        const arg = tokens[i + 2];
        const afterArg = tokens[i + 3];
        if (
          arg &&
          arg.kind === 'string' &&
          afterArg &&
          afterArg.kind === 'punct' &&
          (afterArg.value === ')' || afterArg.value === ',')
        ) {
          maybeEditString(arg);
          i += 2;
        }
        continue;
      }

      if (next.kind === 'punct' && next.value === '.') {
        continue;
      }

      let depth = 0;
      for (let j = i + 1; j < tokens.length; j += 1) {
        const cur = tokens[j]!;
        if (cur.kind === 'punct' && (cur.value === '{' || cur.value === '(' || cur.value === '[')) {
          depth += 1;
          continue;
        }
        if (cur.kind === 'punct' && (cur.value === '}' || cur.value === ')' || cur.value === ']')) {
          depth = Math.max(0, depth - 1);
          continue;
        }
        if (depth === 0 && cur.kind === 'punct' && cur.value === ';') break;
        if (depth === 0 && cur.kind === 'ident' && cur.value === 'from') {
          maybeEditString(tokens[j + 1]);
          i = j + 1;
          break;
        }
      }
      continue;
    }

    if (token.value === 'export') {
      const next = tokens[i + 1];
      if (!next) continue;
      if (next.kind === 'ident' && EXPORT_NON_REEXPORT_KEYWORDS.has(next.value)) continue;
      if (next.kind !== 'punct' || (next.value !== '*' && next.value !== '{')) continue;

      let depth = 0;
      for (let j = i + 1; j < tokens.length; j += 1) {
        const cur = tokens[j]!;
        if (cur.kind === 'punct' && cur.value === '{') {
          depth += 1;
          continue;
        }
        if (cur.kind === 'punct' && cur.value === '}') {
          depth = Math.max(0, depth - 1);
          continue;
        }
        if (depth === 0 && cur.kind === 'punct' && cur.value === ';') break;
        if (depth === 0 && cur.kind === 'ident' && cur.value === 'from') {
          maybeEditString(tokens[j + 1]);
          i = j + 1;
          break;
        }
      }
    }
  }

  if (edits.length === 0) return source;
  let out = '';
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start < cursor) continue;
    out += source.slice(cursor, edit.start) + edit.replacement;
    cursor = edit.end;
  }
  return out + source.slice(cursor);
}

interface PackageRewriteContext {
  files: ReadonlyMap<string, Uint8Array>;
  availableFiles: ReadonlySet<string>;
  mimeByFile: ReadonlyMap<string, string>;
  dataUrlByFile: Map<string, string>;
  jsSpecifiers: ReadonlyMap<string, string>;
  sdkFlags: PackageSdkFlags;
  usesScriptData: boolean;
  usesFontData: boolean;
}

function getAssetDataUrl(ctx: PackageRewriteContext, filePath: string): string | null {
  const cached = ctx.dataUrlByFile.get(filePath);
  if (cached) {
    const mime = ctx.mimeByFile.get(filePath) ?? '';
    if (mime.startsWith('font/')) ctx.usesFontData = true;
    return cached;
  }
  const bytes = ctx.files.get(filePath);
  const mime = ctx.mimeByFile.get(filePath);
  if (!bytes || !mime) return null;
  if (mime.startsWith('font/')) ctx.usesFontData = true;
  const dataUrl = `data:${mime};base64,${encodeBytesBase64(bytes)}`;
  ctx.dataUrlByFile.set(filePath, dataUrl);
  return dataUrl;
}

function decodeCssString(raw: string): string {
  return raw.slice(1, -1).replace(/\\(.)/g, '$1');
}

function rewriteCssText(
  cssText: string,
  cssFilePath: string,
  ctx: PackageRewriteContext,
  visiting: Set<string>,
): string {
  const decoder = new TextDecoder('utf-8');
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
        const strStart = pos;
        pos += 1;
        while (pos < len && cssText[pos] !== quote) {
          if (cssText[pos] === '\\') pos += 2;
          else pos += 1;
        }
        pos = Math.min(len, pos + 1);
        rawRef = decodeCssString(cssText.slice(strStart, pos));
      } else if (/^url\s*\(/i.test(cssText.slice(pos, pos + 12))) {
        const openParen = cssText.indexOf('(', pos);
        let p = openParen + 1;
        while (p < len && /\s/.test(cssText[p]!)) p += 1;
        if (cssText[p] === '"' || cssText[p] === "'") {
          const quote = cssText[p]!;
          const strStart = p;
          p += 1;
          while (p < len && cssText[p] !== quote) {
            if (cssText[p] === '\\') p += 2;
            else p += 1;
          }
          p = Math.min(len, p + 1);
          rawRef = decodeCssString(cssText.slice(strStart, p));
          while (p < len && /\s/.test(cssText[p]!)) p += 1;
          if (cssText[p] === ')') p += 1;
        } else {
          const closeParen = cssText.indexOf(')', p);
          if (closeParen >= 0) {
            rawRef = cssText.slice(p, closeParen).trim();
            p = closeParen + 1;
          }
        }
        pos = p;
      }

      const semi = cssText.indexOf(';', pos);
      if (rawRef !== null && semi >= 0) {
        const media = cssText.slice(pos, semi).trim();
        const resolved = resolvePackageAssetPath(cssFilePath, rawRef, ctx.availableFiles);
        if (resolved && ctx.mimeByFile.get(resolved) === 'text/css' && !visiting.has(resolved)) {
          const nestedBytes = ctx.files.get(resolved);
          if (nestedBytes) {
            visiting.add(resolved);
            const nestedCss = rewriteCssText(decoder.decode(nestedBytes), resolved, ctx, visiting);
            visiting.delete(resolved);
            out += media ? `@media ${media} {\n${nestedCss}\n}` : nestedCss;
            i = semi + 1;
            continue;
          }
        }
      }
    }

    if (
      (ch === 'u' || ch === 'U') &&
      /^url\s*\(/i.test(cssText.slice(i, i + 12)) &&
      (i === 0 || !/[a-zA-Z0-9_-]/.test(cssText[i - 1]!))
    ) {
      const openParen = cssText.indexOf('(', i);
      let pos = openParen + 1;
      while (pos < len && /\s/.test(cssText[pos]!)) pos += 1;
      let rawRef: string | null = null;
      let closePos = -1;
      if (cssText[pos] === '"' || cssText[pos] === "'") {
        const quote = cssText[pos]!;
        const strStart = pos;
        pos += 1;
        while (pos < len && cssText[pos] !== quote) {
          if (cssText[pos] === '\\') pos += 2;
          else pos += 1;
        }
        pos = Math.min(len, pos + 1);
        rawRef = decodeCssString(cssText.slice(strStart, pos));
        while (pos < len && /\s/.test(cssText[pos]!)) pos += 1;
        if (cssText[pos] === ')') closePos = pos;
      } else {
        const closeParen = cssText.indexOf(')', pos);
        if (closeParen >= 0) {
          rawRef = cssText.slice(pos, closeParen).trim();
          closePos = closeParen;
        }
      }

      if (rawRef !== null && closePos >= 0) {
        const resolved = resolvePackageAssetPath(cssFilePath, rawRef, ctx.availableFiles);
        const dataUrl = resolved ? getAssetDataUrl(ctx, resolved) : null;
        if (dataUrl) {
          out += `url("${dataUrl}")`;
          i = closePos + 1;
          continue;
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

interface ParsedAttr {
  name: string;
  lowerName: string;
  value: string | null;
}

function parseHtmlTagAttributes(attrSlice: string): { attrs: ParsedAttr[]; selfClosing: boolean } {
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
        const valStart = i + 1;
        const close = attrSlice.indexOf(quote, valStart);
        if (close >= 0) {
          value = decodeHtmlEntities(attrSlice.slice(valStart, close));
          i = close + 1;
        } else {
          value = decodeHtmlEntities(attrSlice.slice(valStart));
          i = len;
        }
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(attrSlice[i]!)) i += 1;
        value = decodeHtmlEntities(attrSlice.slice(valStart, i));
      }
    }
    attrs.push({ name, lowerName: name.toLowerCase(), value });
  }

  return { attrs, selfClosing };
}

function serializeHtmlTag(tagName: string, attrs: readonly ParsedAttr[], selfClosing: boolean): string {
  const rendered = attrs.map((attr) =>
    attr.value === null ? attr.name : `${attr.name}="${escapeHtmlAttr(attr.value)}"`,
  );
  const body = rendered.length > 0 ? ` ${rendered.join(' ')}` : '';
  return `<${tagName}${body}${selfClosing ? ' /' : ''}>`;
}

function findTagClose(html: string, startIndex: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = startIndex; i < html.length; i += 1) {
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

function rewriteSrcsetValue(srcset: string, entryPath: string, ctx: PackageRewriteContext): string {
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
    const resolved = resolvePackageAssetPath(entryPath, rawUrl, ctx.availableFiles);
    const dataUrl = resolved ? getAssetDataUrl(ctx, resolved) : null;
    const finalUrl = dataUrl ?? rawUrl;
    parts.push(descriptor ? `${finalUrl} ${descriptor}` : finalUrl);
  }
  return parts.join(', ');
}

function insertAtHeadStart(html: string, snippet: string): string {
  if (!snippet) return html;
  const offset = html.startsWith('\ufeff') ? 1 : 0;
  const content = html.slice(offset);
  const scan = /<!--[\s\S]*?-->|(<head\b[^>]*>)|(<html\b[^>]*>)|(<!doctype\b[^>]*>)/gi;
  let headOpenEnd = -1;
  let htmlOpenEnd = -1;
  let doctypeEnd = -1;
  let match: RegExpExecArray | null;
  while ((match = scan.exec(content)) !== null) {
    if (match[1] && headOpenEnd < 0) {
      headOpenEnd = match.index + match[0].length;
      break;
    }
    if (match[2] && htmlOpenEnd < 0) htmlOpenEnd = match.index + match[0].length;
    if (match[3] && doctypeEnd < 0) doctypeEnd = match.index + match[0].length;
  }
  const insertAt =
    headOpenEnd >= 0 ? headOpenEnd : htmlOpenEnd >= 0 ? htmlOpenEnd : doctypeEnd >= 0 ? doctypeEnd : 0;
  return html.slice(0, offset + insertAt) + snippet + html.slice(offset + insertAt);
}

function buildPackageFetchShim(
  viewPackage: BrowserViewPackage,
  mimeByFile: ReadonlyMap<string, string>,
): string {
  const entries: Array<[string, { m: string; d: string }]> = [];
  const prioritized = [...viewPackage.files.entries()].sort(([a], [b]) => {
    const aJs = mimeByFile.get(a) === 'text/javascript' ? 1 : 0;
    const bJs = mimeByFile.get(b) === 'text/javascript' ? 1 : 0;
    return aJs - bJs;
  });

  for (const [relative, bytes] of prioritized) {
    const mime = mimeByFile.get(relative);
    if (!mime) continue;
    entries.push([relative, { m: mime, d: encodeBytesBase64(bytes) }]);
  }

  if (entries.length === 0) return '';

  const lastSlash = viewPackage.entry.lastIndexOf('/');
  const entryDir = lastSlash >= 0 ? viewPackage.entry.slice(0, lastSlash + 1) : '';
  const payload = safeJsonForScript({ entryDir, entries });

  return `<script data-cindy-pkg-fetch>
(()=>{
const nativeFetch=window.fetch.bind(window);
const CtorMap=Map;
const CtorResponse=Response;
const CtorUint8Array=Uint8Array;
const CtorURL=URL;
const CtorRequest=Request;
const nativeAtob=atob;
const nativeDecode=decodeURIComponent;
const cfg=${payload};
const assets=new CtorMap(cfg.entries);
const base='https://pkg.cindy.invalid/'+cfg.entryDir.split('/').map(encodeURIComponent).join('/');
const decodeBytes=b64=>{
 const bin=nativeAtob(b64);
 const out=new CtorUint8Array(bin.length);
 for(let i=0;i<bin.length;i+=1)out[i]=bin.charCodeAt(i);
 return out;
};
const resolveKey=raw=>{
 if(typeof raw!=='string')return null;
 const trimmed=raw.trim();
 if(!trimmed||trimmed.startsWith('#')||trimmed.startsWith('//')||/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed))return null;
 const clean=trimmed.split(/[?#]/,1)[0].trim();
 if(!clean)return null;
 try{
  const target=clean.startsWith('/__cindy/assets/')
   ?new CtorURL(clean.slice('/__cindy/assets/'.length),'https://pkg.cindy.invalid/')
   :clean.startsWith('/')
    ?new CtorURL(clean.replace(/^\\/+/, ''),'https://pkg.cindy.invalid/')
    :new CtorURL(clean,base);
  if(target.origin!=='https://pkg.cindy.invalid')return null;
  const key=target.pathname.replace(/^\\/+/, '').split('/').map(nativeDecode).join('/');
  return assets.has(key)?key:null;
 }catch{return null;}
};
window.fetch=function(input,init){
 const method=((init&&init.method)||(input instanceof CtorRequest?input.method:'GET')||'GET').toUpperCase();
 if(method==='GET'||method==='HEAD'){
  const rawUrl=typeof input==='string'?input:input instanceof CtorURL?input.href:input instanceof CtorRequest?input.url:'';
  const key=resolveKey(rawUrl);
  if(key!==null){
   const item=assets.get(key);
   if(item){
    return Promise.resolve(new CtorResponse(method==='HEAD'?null:decodeBytes(item.d),{
     status:200,
     headers:{'content-type':item.m,'x-content-type-options':'nosniff'},
    }));
   }
  }
 }
 return nativeFetch(input,init);
};
})();
</script>`;
}

export function rewriteViewPackageToInlineHtml(
  viewPackage: BrowserViewPackage,
  sdkFlags: PackageSdkFlags,
  nonce: string,
): RewrittenPackageEntry {
  const mimeByFile = new Map<string, string>();
  for (const relative of viewPackage.files.keys()) {
    const mime = pluginAssetType(relative);
    if (!mime) throw new Error('MCP_APP_INVALID_VIEW_PACKAGE');
    mimeByFile.set(relative, mime);
  }

  const availableFiles = new Set(viewPackage.files.keys());
  const pkgPrefix = `@cindy-pkg-${nonce}/`;
  const jsSpecifiers = new Map<string, string>();
  for (const [relative, mime] of mimeByFile) {
    if (mime === 'text/javascript') {
      jsSpecifiers.set(relative, `${pkgPrefix}${relative}`);
    }
  }

  const ctx: PackageRewriteContext = {
    files: viewPackage.files,
    availableFiles,
    mimeByFile,
    dataUrlByFile: new Map<string, string>(),
    jsSpecifiers,
    sdkFlags,
    usesScriptData: false,
    usesFontData: false,
  };

  const resolveModuleSpecifier = (importerPath: string, rawSpecifier: string): string | null => {
    const clean = rawSpecifier.trim().split(/[?#]/, 1)[0]?.trim() ?? '';
    if (clean === HOST_APP_SDK_PATH && sdkFlags.hasSdk) return '@modelcontextprotocol/ext-apps';
    if (clean === CINDY_VIEW_STATE_SDK_PATH && sdkFlags.hasViewState) return '@cindy/ext-apps';
    if (clean === CINDY_VIEW_STATE_REACT_SDK_PATH && sdkFlags.hasViewState) {
      return '@cindy/ext-apps/react';
    }
    if (clean === CINDY_COMPOSER_ATTACHMENT_SDK_PATH && sdkFlags.hasComposer) {
      return '@cindy/ext-apps/composer-attachment';
    }
    if (
      !clean.startsWith('./') &&
      !clean.startsWith('../') &&
      !clean.startsWith('/')
    ) {
      return null;
    }
    const resolved = resolvePackageAssetPath(importerPath, clean, availableFiles);
    if (!resolved) return null;
    return jsSpecifiers.get(resolved) ?? null;
  };

  const decoder = new TextDecoder('utf-8');
  const packageImports: Record<string, string> = {};
  for (const [relative, specifier] of jsSpecifiers) {
    const rawBytes = viewPackage.files.get(relative)!;
    const rawSource = decoder.decode(rawBytes);
    const rewrittenSource = rewriteEsModuleSpecifiers(rawSource, (spec) =>
      resolveModuleSpecifier(relative, spec),
    );
    packageImports[specifier] = jsDataModuleUrl(rewrittenSource);
  }
  if (Object.keys(packageImports).length > 0) {
    ctx.usesScriptData = true;
  }

  const rawHtml = viewPackage.html;
  const entryPath = viewPackage.entry;
  let mergedImportMap = false;
  let out = '';
  let i = 0;
  const len = rawHtml.length;

  while (i < len) {
    const lt = rawHtml.indexOf('<', i);
    if (lt < 0) {
      out += rawHtml.slice(i);
      break;
    }
    out += rawHtml.slice(i, lt);
    i = lt;

    if (rawHtml.startsWith('<!--', i)) {
      const end = rawHtml.indexOf('-->', i + 4);
      const nextPos = end >= 0 ? end + 3 : len;
      out += rawHtml.slice(i, nextPos);
      i = nextPos;
      continue;
    }

    if (rawHtml.startsWith('<!', i) || rawHtml.startsWith('<?', i) || rawHtml.startsWith('</', i)) {
      const close = findTagClose(rawHtml, i + 2);
      const nextPos = close >= 0 ? close + 1 : len;
      out += rawHtml.slice(i, nextPos);
      i = nextPos;
      continue;
    }

    const nameMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(rawHtml.slice(i));
    if (!nameMatch) {
      out += '<';
      i += 1;
      continue;
    }

    const tagName = nameMatch[1]!;
    const lowerTag = tagName.toLowerCase();
    const closeIdx = findTagClose(rawHtml, i + nameMatch[0].length);
    if (closeIdx < 0) {
      out += rawHtml.slice(i);
      break;
    }

    const attrSlice = rawHtml.slice(i + nameMatch[0].length, closeIdx);
    const { attrs, selfClosing } = parseHtmlTagAttributes(attrSlice);

    if (lowerTag === 'script') {
      const closeTagRe = /<\/script(?:[\t\n\f\r /][^>]*)?>/i;
      closeTagRe.lastIndex = 0;
      const bodyStart = closeIdx + 1;
      const tail = rawHtml.slice(bodyStart);
      const closeMatch = closeTagRe.exec(tail);
      const bodyEnd = closeMatch ? bodyStart + closeMatch.index : len;
      const afterScript = closeMatch ? bodyEnd + closeMatch[0].length : len;
      const body = rawHtml.slice(bodyStart, bodyEnd);

      const typeAttr = attrs.find((a) => a.lowerName === 'type');
      const normalizedType = (typeAttr?.value ?? '').trim().toLowerCase();
      const srcAttr = attrs.find((a) => a.lowerName === 'src');

      if (normalizedType === 'importmap') {
        try {
          const parsed = JSON.parse(body);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const existingImports: Record<string, unknown> =
              parsed.imports && typeof parsed.imports === 'object' && !Array.isArray(parsed.imports)
                ? { ...(parsed.imports as Record<string, unknown>) }
                : {};
            for (const [key, val] of Object.entries(existingImports)) {
              if (typeof val === 'string') {
                const mapped = resolveModuleSpecifier(entryPath, val);
                if (mapped && packageImports[mapped]) {
                  existingImports[key] = packageImports[mapped];
                }
              }
            }
            const nextMap = {
              ...parsed,
              imports: {
                ...existingImports,
                ...packageImports,
              },
            };
            mergedImportMap = true;
            out += `${serializeHtmlTag(tagName, attrs, false)}${safeJsonForScript(nextMap)}</script>`;
            i = afterScript;
            continue;
          }
        } catch {
          out += rawHtml.slice(i, afterScript);
          i = afterScript;
          continue;
        }
      }

      if (normalizedType === 'module') {
        if (srcAttr?.value) {
          const resolved = resolvePackageAssetPath(entryPath, srcAttr.value, availableFiles);
          const pkgSpec = resolved ? jsSpecifiers.get(resolved) : null;
          if (pkgSpec) {
            const kept = attrs.filter(
              (a) =>
                a.lowerName !== 'src' &&
                a.lowerName !== 'integrity' &&
                a.lowerName !== 'crossorigin',
            );
            ctx.usesScriptData = true;
            out += `${serializeHtmlTag(tagName, kept, false)}import ${JSON.stringify(pkgSpec)};</script>`;
            i = afterScript;
            continue;
          }
        } else if (body.trim()) {
          const rewrittenBody = rewriteEsModuleSpecifiers(body, (spec) =>
            resolveModuleSpecifier(entryPath, spec),
          );
          out += `${serializeHtmlTag(tagName, attrs, false)}${rewrittenBody}</script>`;
          i = afterScript;
          continue;
        }
      } else if (CLASSIC_SCRIPT_TYPES.has(normalizedType) && srcAttr?.value) {
        const resolved = resolvePackageAssetPath(entryPath, srcAttr.value, availableFiles);
        if (resolved && mimeByFile.get(resolved) === 'text/javascript') {
          const dataUrl = getAssetDataUrl(ctx, resolved);
          if (dataUrl) {
            ctx.usesScriptData = true;
            const kept = attrs
              .filter((a) => a.lowerName !== 'integrity' && a.lowerName !== 'crossorigin')
              .map((a) => (a.lowerName === 'src' ? { ...a, value: dataUrl } : a));
            out += `${serializeHtmlTag(tagName, kept, false)}${body}</script>`;
            i = afterScript;
            continue;
          }
        }
      }

      out += rawHtml.slice(i, afterScript);
      i = afterScript;
      continue;
    }

    if (lowerTag === 'style') {
      const closeTagRe = /<\/style(?:[\t\n\f\r /][^>]*)?>/i;
      const bodyStart = closeIdx + 1;
      const tail = rawHtml.slice(bodyStart);
      const closeMatch = closeTagRe.exec(tail);
      const bodyEnd = closeMatch ? bodyStart + closeMatch.index : len;
      const afterStyle = closeMatch ? bodyEnd + closeMatch[0].length : len;
      const body = rawHtml.slice(bodyStart, bodyEnd);
      const rewrittenCss = sanitizeInlineStyleText(rewriteCssText(body, entryPath, ctx, new Set()));
      out += `${serializeHtmlTag(tagName, attrs, false)}${rewrittenCss}</style>`;
      i = afterStyle;
      continue;
    }

    if (lowerTag === 'link') {
      const relTokens = (attrs.find((a) => a.lowerName === 'rel')?.value ?? '')
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      const hrefAttr = attrs.find((a) => a.lowerName === 'href');
      if (hrefAttr?.value) {
        const resolved = resolvePackageAssetPath(entryPath, hrefAttr.value, availableFiles);
        if (resolved) {
          if (relTokens.includes('stylesheet') && mimeByFile.get(resolved) === 'text/css') {
            const cssBytes = viewPackage.files.get(resolved)!;
            const rewrittenCss = sanitizeInlineStyleText(
              rewriteCssText(decoder.decode(cssBytes), resolved, ctx, new Set([resolved])),
            );
            const media = attrs.find((a) => a.lowerName === 'media')?.value;
            const mediaAttr = media ? ` media="${escapeHtmlAttr(media)}"` : '';
            out += `<style${mediaAttr}>${rewrittenCss}</style>`;
            i = closeIdx + 1;
            continue;
          }
          if (relTokens.includes('modulepreload') && jsSpecifiers.has(resolved)) {
            i = closeIdx + 1;
            continue;
          }
          if (
            relTokens.includes('icon') ||
            relTokens.includes('shortcut') ||
            relTokens.includes('apple-touch-icon') ||
            relTokens.includes('mask-icon') ||
            relTokens.includes('preload')
          ) {
            const dataUrl = getAssetDataUrl(ctx, resolved);
            if (dataUrl) {
              const asAttr = attrs.find((a) => a.lowerName === 'as')?.value?.toLowerCase();
              if (asAttr === 'font') ctx.usesFontData = true;
              const updated = attrs
                .filter((a) => a.lowerName !== 'integrity' && a.lowerName !== 'crossorigin')
                .map((a) => (a.lowerName === 'href' ? { ...a, value: dataUrl } : a));
              out += serializeHtmlTag(tagName, updated, selfClosing);
              i = closeIdx + 1;
              continue;
            }
          }
        }
      }
      out += rawHtml.slice(i, closeIdx + 1);
      i = closeIdx + 1;
      continue;
    }

    let tagModified = false;
    const updatedAttrs = attrs.map((attr) => {
      if (attr.value === null) return attr;
      if (
        (lowerTag === 'img' ||
          lowerTag === 'source' ||
          lowerTag === 'video' ||
          lowerTag === 'audio' ||
          lowerTag === 'input') &&
        (attr.lowerName === 'src' || attr.lowerName === 'poster')
      ) {
        const resolved = resolvePackageAssetPath(entryPath, attr.value, availableFiles);
        const dataUrl = resolved ? getAssetDataUrl(ctx, resolved) : null;
        if (dataUrl) {
          tagModified = true;
          return { ...attr, value: dataUrl };
        }
      }
      if ((lowerTag === 'img' || lowerTag === 'source') && attr.lowerName === 'srcset') {
        const rewritten = rewriteSrcsetValue(attr.value, entryPath, ctx);
        if (rewritten !== attr.value) {
          tagModified = true;
          return { ...attr, value: rewritten };
        }
      }
      if (lowerTag === 'image' && (attr.lowerName === 'href' || attr.lowerName === 'xlink:href')) {
        const resolved = resolvePackageAssetPath(entryPath, attr.value, availableFiles);
        const dataUrl = resolved ? getAssetDataUrl(ctx, resolved) : null;
        if (dataUrl) {
          tagModified = true;
          return { ...attr, value: dataUrl };
        }
      }
      if (attr.lowerName === 'style' && /url\s*\(/i.test(attr.value)) {
        const rewritten = rewriteCssText(attr.value, entryPath, ctx, new Set());
        if (rewritten !== attr.value) {
          tagModified = true;
          return { ...attr, value: rewritten };
        }
      }
      return attr;
    });

    out += tagModified ? serializeHtmlTag(tagName, updatedAttrs, selfClosing) : rawHtml.slice(i, closeIdx + 1);
    i = closeIdx + 1;
  }

  if (Object.keys(packageImports).length > 0 && !mergedImportMap) {
    const importMapTag = `<script type="importmap">${safeJsonForScript({ imports: packageImports })}</script>`;
    out = insertAtHeadStart(out, importMapTag);
  }

  const fetchShimScript = buildPackageFetchShim(viewPackage, mimeByFile);
  return {
    html: out,
    usesScriptData: ctx.usesScriptData,
    usesFontData: ctx.usesFontData,
    fetchShimScript,
  };
}
