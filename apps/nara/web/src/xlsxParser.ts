import pako from 'pako';
import { TABLE_MAX_CELLS, TABLE_MAX_COLUMNS, TABLE_MAX_ROWS } from './fileTable';

export const XLSX_MAX_ZIP_ENTRIES = 512;
export const XLSX_MAX_ENTRY_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
export const XLSX_MAX_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
export const XLSX_MAX_CELL_CHARS = 2_000;
export const XLSX_MAX_RENDERED_CHARS = 500_000;

export type XlsxParseErrorCode =
  | 'encrypted-or-legacy'
  | 'invalid-zip'
  | 'zip-limit-exceeded'
  | 'invalid-xml'
  | 'no-worksheets';

export class XlsxParseError extends Error {
  readonly code: XlsxParseErrorCode;

  constructor(code: XlsxParseErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'XlsxParseError';
    this.code = code;
  }
}

interface ZipEntry {
  name: string;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

interface InflateBudget {
  remaining: number;
}

type NumFmtKind =
  | 'number'
  | 'date'
  | 'time'
  | 'datetime'
  | 'duration-h'
  | 'duration-m'
  | 'duration-s'
  | 'percent';

interface SheetDescriptor {
  name: string;
  targetPath: string;
}

export interface XlsxSheetData {
  name: string;
  sheetIndex: number;
  headers: string[];
  rows: string[][];
  rowNumbers: number[];
  totalRows: number;
  totalColumns: number;
  truncatedRows: boolean;
  truncatedColumns: boolean;
  numeric: boolean[];
}

export interface XlsxWorkbook {
  readonly sheetNames: readonly string[];
  readSheet(sheetIndex: number): XlsxSheetData;
  readSheetAsync(sheetIndex: number, signal?: AbortSignal): Promise<XlsxSheetData>;
}

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const INFLATE_CHUNK_BYTES = 64 * 1024;
const ASYNC_TIME_SLICE_MS = 8;

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function makeAbortError(): Error {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw makeAbortError();
}

function yieldToUiThread(signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) reject(makeAbortError());
      else resolve();
    }, 0);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
const UTF8_DECODER = new TextDecoder('utf-8');
const CELL_REF_RE = /^([A-Z]+)(\d+)$/i;
const NUMERIC_DISPLAY_RE = /^[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?(?:[eE][-+]?\d+)?%?$/;
const BUILTIN_DATE_IDS = new Set([14, 15, 16, 17, 27, 28, 29, 30, 31, 36, 50, 51, 52, 53, 54, 57, 58]);
const BUILTIN_TIME_IDS = new Set([18, 19, 20, 21, 32, 33, 34, 35, 45, 47, 55, 56]);
const BUILTIN_DURATION_IDS = new Set([46]);
const BUILTIN_DATETIME_IDS = new Set([22]);
const BUILTIN_PERCENT_IDS = new Set([9, 10]);

export function columnIndexToLabel(index: number): string {
  let n = index + 1;
  let label = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    label = String.fromCharCode(65 + rem) + label;
    n = Math.floor((n - 1) / 26);
  }
  return label;
}

function columnLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) {
    const code = letters.charCodeAt(i) & ~32;
    if (code < 65 || code > 90) return -1;
    idx = idx * 26 + (code - 64);
  }
  return idx - 1;
}

function normalizeZipPath(raw: string): string | null {
  const replaced = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = replaced.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') return null;
    out.push(part);
  }
  return out.length > 0 ? out.join('/') : null;
}

function resolveWorkbookTarget(target: string): string | null {
  const cleaned = target.replace(/\\/g, '/').trim();
  if (!cleaned) return null;
  if (cleaned.startsWith('/')) return normalizeZipPath(cleaned.slice(1));
  const combined = cleaned.startsWith('xl/') ? cleaned : `xl/${cleaned}`;
  const segments = combined.split('/');
  const resolved: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (resolved.length === 0) return null;
      resolved.pop();
    } else {
      resolved.push(seg);
    }
  }
  return resolved.length > 0 ? resolved.join('/') : null;
}

function isOle2Container(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1
  );
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function indexZipEntries(bytes: Uint8Array): Map<string, ZipEntry> {
  if (isOle2Container(bytes)) {
    throw new XlsxParseError('encrypted-or-legacy');
  }
  if (bytes.length < 22) {
    throw new XlsxParseError('invalid-zip');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minPos = Math.max(0, bytes.length - 22 - 65535);
  let eocdPos = -1;
  for (let pos = bytes.length - 22; pos >= minPos; pos -= 1) {
    if (view.getUint32(pos, true) === EOCD_SIG) {
      const commentLen = view.getUint16(pos + 20, true);
      if (pos + 22 + commentLen === bytes.length) {
        eocdPos = pos;
        break;
      }
    }
  }
  if (eocdPos < 0) {
    throw new XlsxParseError('invalid-zip');
  }
  const entryCount = view.getUint16(eocdPos + 10, true);
  const cdSize = view.getUint32(eocdPos + 12, true);
  const cdOffset = view.getUint32(eocdPos + 16, true);
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new XlsxParseError('invalid-zip');
  }
  if (entryCount > XLSX_MAX_ZIP_ENTRIES) {
    throw new XlsxParseError('zip-limit-exceeded');
  }
  if (cdOffset + cdSize > eocdPos) {
    throw new XlsxParseError('invalid-zip');
  }

  const entries = new Map<string, ZipEntry>();
  let cursor = cdOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > cdOffset + cdSize || view.getUint32(cursor, true) !== CD_SIG) {
      throw new XlsxParseError('invalid-zip');
    }
    const flags = view.getUint16(cursor + 8, true);
    if ((flags & 0x0001) !== 0) {
      throw new XlsxParseError('encrypted-or-legacy');
    }
    const method = view.getUint16(cursor + 10, true);
    const crc32 = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    const nameStart = cursor + 46;
    const nextCursor = nameStart + nameLen + extraLen + commentLen;
    if (nextCursor > cdOffset + cdSize) {
      throw new XlsxParseError('invalid-zip');
    }
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw new XlsxParseError('invalid-zip');
    }
    const rawName = UTF8_DECODER.decode(bytes.subarray(nameStart, nameStart + nameLen));
    const normalized = normalizeZipPath(rawName);
    if (normalized) {
      entries.set(normalized.toLowerCase(), {
        name: normalized,
        method,
        crc32,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
    }
    cursor = nextCursor;
  }
  return entries;
}

function inflateBounded(compressed: Uint8Array, maxBytes: number): Uint8Array {
  const inflator = new pako.Inflate({ raw: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  let endStatus: number | null = null;
  inflator.onData = (chunk: Uint8Array) => {
    total += chunk.byteLength;
    if (total > maxBytes) {
      exceeded = true;
      return;
    }
    chunks.push(chunk.slice());
  };
  inflator.onEnd = (status: number) => {
    endStatus = status;
  };
  for (let offset = 0; offset < compressed.byteLength; offset += INFLATE_CHUNK_BYTES) {
    const end = Math.min(offset + INFLATE_CHUNK_BYTES, compressed.byteLength);
    const isFinal = end >= compressed.byteLength;
    inflator.push(compressed.subarray(offset, end), isFinal);
    if (exceeded) {
      throw new XlsxParseError('zip-limit-exceeded');
    }
    if (inflator.err) {
      throw new XlsxParseError('invalid-zip');
    }
  }
  if (endStatus !== 0) {
    throw new XlsxParseError('invalid-zip');
  }
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    merged.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return merged;
}

async function inflateBoundedAsync(
  compressed: Uint8Array,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  throwIfAborted(signal);
  const inflator = new pako.Inflate({ raw: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  let endStatus: number | null = null;
  inflator.onData = (chunk: Uint8Array) => {
    total += chunk.byteLength;
    if (total > maxBytes) {
      exceeded = true;
      return;
    }
    chunks.push(chunk.slice());
  };
  inflator.onEnd = (status: number) => {
    endStatus = status;
  };
  let sliceStart = nowMs();
  for (let offset = 0; offset < compressed.byteLength; offset += INFLATE_CHUNK_BYTES) {
    throwIfAborted(signal);
    const end = Math.min(offset + INFLATE_CHUNK_BYTES, compressed.byteLength);
    const isFinal = end >= compressed.byteLength;
    inflator.push(compressed.subarray(offset, end), isFinal);
    if (exceeded) {
      throw new XlsxParseError('zip-limit-exceeded');
    }
    if (inflator.err) {
      throw new XlsxParseError('invalid-zip');
    }
    if (!isFinal && nowMs() - sliceStart >= ASYNC_TIME_SLICE_MS) {
      await yieldToUiThread(signal);
      sliceStart = nowMs();
    }
  }
  if (endStatus !== 0) {
    throw new XlsxParseError('invalid-zip');
  }
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    merged.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return merged;
}

function readZipEntryRawSlice(
  bytes: Uint8Array,
  entries: ReadonlyMap<string, ZipEntry>,
  entryPath: string,
  budget: InflateBudget,
): { entry: ZipEntry; rawSlice: Uint8Array; maxAllowed: number } | null {
  const entry = entries.get(entryPath.toLowerCase());
  if (!entry) return null;
  const maxAllowed = Math.min(XLSX_MAX_ENTRY_UNCOMPRESSED_BYTES, budget.remaining);
  if (entry.uncompressedSize > maxAllowed) {
    throw new XlsxParseError('zip-limit-exceeded');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const off = entry.localHeaderOffset;
  if (off + 30 > bytes.length || view.getUint32(off, true) !== LFH_SIG) {
    throw new XlsxParseError('invalid-zip');
  }
  const localNameLen = view.getUint16(off + 26, true);
  const localExtraLen = view.getUint16(off + 28, true);
  const dataStart = off + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.length) {
    throw new XlsxParseError('invalid-zip');
  }
  return { entry, rawSlice: bytes.subarray(dataStart, dataEnd), maxAllowed };
}

function decodeZipOutput(output: Uint8Array, entry: ZipEntry): { text: string; byteLength: number } {
  if (output.byteLength !== entry.uncompressedSize || computeCrc32(output) !== entry.crc32) {
    throw new XlsxParseError('invalid-zip');
  }
  const text = UTF8_DECODER.decode(output);
  return {
    text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text,
    byteLength: output.byteLength,
  };
}

function readZipEntryWithSize(
  bytes: Uint8Array,
  entries: ReadonlyMap<string, ZipEntry>,
  entryPath: string,
  budget: InflateBudget,
): { text: string; byteLength: number } | null {
  const located = readZipEntryRawSlice(bytes, entries, entryPath, budget);
  if (!located) return null;
  const { entry, rawSlice, maxAllowed } = located;
  let output: Uint8Array;
  if (entry.method === 0) {
    if (rawSlice.byteLength > maxAllowed) {
      throw new XlsxParseError('zip-limit-exceeded');
    }
    output = rawSlice;
  } else if (entry.method === 8) {
    output = inflateBounded(rawSlice, maxAllowed);
  } else {
    throw new XlsxParseError('invalid-zip');
  }
  return decodeZipOutput(output, entry);
}

function readZipEntryText(
  bytes: Uint8Array,
  entries: ReadonlyMap<string, ZipEntry>,
  entryPath: string,
  budget: InflateBudget,
): string | null {
  const result = readZipEntryWithSize(bytes, entries, entryPath, budget);
  if (!result) return null;
  budget.remaining -= result.byteLength;
  return result.text;
}

async function readZipEntryWithSizeAsync(
  bytes: Uint8Array,
  entries: ReadonlyMap<string, ZipEntry>,
  entryPath: string,
  budget: InflateBudget,
  signal?: AbortSignal,
): Promise<{ text: string; byteLength: number } | null> {
  throwIfAborted(signal);
  const located = readZipEntryRawSlice(bytes, entries, entryPath, budget);
  if (!located) return null;
  const { entry, rawSlice, maxAllowed } = located;
  let output: Uint8Array;
  if (entry.method === 0) {
    if (rawSlice.byteLength > maxAllowed) {
      throw new XlsxParseError('zip-limit-exceeded');
    }
    output = rawSlice;
  } else if (entry.method === 8) {
    output = await inflateBoundedAsync(rawSlice, maxAllowed, signal);
  } else {
    throw new XlsxParseError('invalid-zip');
  }
  throwIfAborted(signal);
  return decodeZipOutput(output, entry);
}

async function readZipEntryTextAsync(
  bytes: Uint8Array,
  entries: ReadonlyMap<string, ZipEntry>,
  entryPath: string,
  budget: InflateBudget,
  signal?: AbortSignal,
): Promise<string | null> {
  const result = await readZipEntryWithSizeAsync(bytes, entries, entryPath, budget, signal);
  if (!result) return null;
  budget.remaining -= result.byteLength;
  return result.text;
}

function parseXmlDocument(xml: string): Document {
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new XlsxParseError('invalid-xml');
  }
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0 || !doc.documentElement) {
    throw new XlsxParseError('invalid-xml');
  }
  return doc;
}

function elementsByLocalName(parent: Document | Element, localName: string): Element[] {
  const result: Element[] = [];
  const nodes = parent.getElementsByTagName('*');
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i]!;
    if (el.localName === localName) result.push(el);
  }
  return result;
}

function directChildrenByLocalName(parent: Element, localName: string): Element[] {
  const result: Element[] = [];
  for (let child = parent.firstElementChild; child; child = child.nextElementSibling) {
    if (child.localName === localName) result.push(child);
  }
  return result;
}

function attrByLocalName(el: Element, localName: string): string | null {
  const direct = el.getAttribute(localName);
  if (direct !== null) return direct;
  for (let i = 0; i < el.attributes.length; i += 1) {
    const attr = el.attributes[i]!;
    if (attr.localName === localName) return attr.value;
  }
  return null;
}

function decodeSpreadsheetEscapes(text: string): string {
  if (!text.includes('_x')) return text;
  return text.replace(/_x([0-9a-fA-F]{4})_/g, (_match, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

function extractRichText(container: Element): string {
  let out = '';
  for (let child = container.firstElementChild; child; child = child.nextElementSibling) {
    if (child.localName === 't') {
      out += child.textContent ?? '';
    } else if (child.localName === 'r') {
      for (const t of directChildrenByLocalName(child, 't')) {
        out += t.textContent ?? '';
      }
    }
  }
  return decodeSpreadsheetEscapes(out);
}

function classifyFormatCode(code: string): NumFmtKind {
  const firstSection = code.split(';')[0]!.replace(/"[^"]*"/g, '').replace(/[\\_]./g, '');
  const durationToken = /\[(h+|m+|s+)\]/i.exec(firstSection);
  if (durationToken) {
    const unit = durationToken[1]![0]!.toLowerCase();
    if (unit === 'h') return 'duration-h';
    if (unit === 'm') return 'duration-m';
    return 'duration-s';
  }
  const cleaned = firstSection.replace(/\[[^\]]*\]/g, '');
  if (cleaned.includes('%')) return 'percent';
  const lower = cleaned.toLowerCase().replace(/am\/pm|a\/p/g, '');
  const hasTime = /[hs]/.test(lower);
  const hasDate = /[yd]/.test(lower) || (!hasTime && /m/.test(lower));
  if (hasDate && hasTime) return 'datetime';
  if (hasDate) return 'date';
  if (hasTime) return 'time';
  return 'number';
}

function parseStyleFormats(xml: string | null): NumFmtKind[] {
  if (!xml) return [];
  const doc = parseXmlDocument(xml);
  const customCodes = new Map<number, string>();
  for (const numFmt of elementsByLocalName(doc, 'numFmt')) {
    const id = Number(numFmt.getAttribute('numFmtId'));
    const code = numFmt.getAttribute('formatCode') ?? '';
    if (Number.isInteger(id)) customCodes.set(id, code);
  }
  const cellXfs = elementsByLocalName(doc, 'cellXfs')[0];
  if (!cellXfs) return [];
  return directChildrenByLocalName(cellXfs, 'xf').map((xf) => {
    const numFmtId = Number(xf.getAttribute('numFmtId') ?? 0);
    const custom = customCodes.get(numFmtId);
    if (custom) return classifyFormatCode(custom);
    if (BUILTIN_DATETIME_IDS.has(numFmtId)) return 'datetime';
    if (BUILTIN_DATE_IDS.has(numFmtId)) return 'date';
    if (BUILTIN_DURATION_IDS.has(numFmtId)) return 'duration-h';
    if (BUILTIN_TIME_IDS.has(numFmtId)) return 'time';
    if (BUILTIN_PERCENT_IDS.has(numFmtId)) return 'percent';
    return 'number';
  });
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g, (match, hex, dec, named) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    switch (named) {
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
        return match;
    }
  });
}

const SI_NEXT_RE =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<(?:[A-Za-z_][\w.-]*:)?si(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\s*\/?>/g;
const SI_END_RE = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\/(?:[A-Za-z_][\w.-]*:)?si\s*>/g;
const RPH_OR_CDATA_RE =
  /<!\[CDATA\[[\s\S]*?\]\]>|<(?:[A-Za-z_][\w.-]*:)?rPh(?:\s+(?:[^>"'/]|\/(?!>)|"[^"]*"|'[^']*')*)?>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?rPh\s*>/g;
const T_ELEMENT_RE =
  /<(?:[A-Za-z_][\w.-]*:)?t(?:\s+(?:[^>"'/]|\/(?!>)|"[^"]*"|'[^']*')*)?>((?:[^<]|<!\[CDATA\[[\s\S]*?\]\]>|<(?!\!\[CDATA\[|\/(?:[A-Za-z_][\w.-]*:)?t\s*>))*)<\/(?:[A-Za-z_][\w.-]*:)?t\s*>/g;
const CDATA_SEGMENT_RE = /<!\[CDATA\[([\s\S]*?)\]\]>/g;

function decodeTextWithCdata(raw: string): string {
  if (!raw.includes('<![CDATA[')) {
    return decodeXmlEntities(raw);
  }
  let out = '';
  let lastIndex = 0;
  CDATA_SEGMENT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CDATA_SEGMENT_RE.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      out += decodeXmlEntities(raw.slice(lastIndex, match.index));
    }
    out += match[1]!;
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < raw.length) {
    out += decodeXmlEntities(raw.slice(lastIndex));
  }
  return out;
}

function extractSharedStringText(siInner: string): string {
  const withoutComments = siInner.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, (m) =>
    m.startsWith('<!--') ? '' : m,
  );
  const withoutPhonetic = withoutComments.replace(RPH_OR_CDATA_RE, (m) => (m.startsWith('<![CDATA[') ? m : ''));
  let out = '';
  T_ELEMENT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = T_ELEMENT_RE.exec(withoutPhonetic)) !== null) {
    out += decodeTextWithCdata(match[1]!);
  }
  return decodeSpreadsheetEscapes(out);
}

class LazySharedStrings {
  private readonly xml: string | null;
  private readonly cache = new Map<number, string>();
  private readonly spans: Array<[number, number]> = [];
  private scanCursor = 0;
  private exhausted = false;

  constructor(xml: string | null) {
    if (xml && /<!(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
      throw new XlsxParseError('invalid-xml');
    }
    this.xml = xml;
    this.exhausted = !xml;
  }

  private scanOneSpan(): boolean {
    if (this.exhausted || !this.xml) return false;
    const xml = this.xml;
    while (this.scanCursor < xml.length) {
      SI_NEXT_RE.lastIndex = this.scanCursor;
      const openMatch = SI_NEXT_RE.exec(xml);
      if (!openMatch) {
        this.exhausted = true;
        return false;
      }
      const token = openMatch[0];
      const tokenEnd = openMatch.index + token.length;
      if (token.startsWith('<!--') || token.startsWith('<![CDATA[')) {
        this.scanCursor = tokenEnd;
        continue;
      }
      if (/\/\s*>$/.test(token)) {
        this.spans.push([0, 0]);
        this.scanCursor = tokenEnd;
        return true;
      }
      let closeMatch: RegExpExecArray | null = null;
      let searchPos = tokenEnd;
      while (searchPos < xml.length) {
        SI_END_RE.lastIndex = searchPos;
        const candidate = SI_END_RE.exec(xml);
        if (!candidate) break;
        const endToken = candidate[0];
        if (endToken.startsWith('<!--') || endToken.startsWith('<![CDATA[')) {
          searchPos = candidate.index + endToken.length;
          continue;
        }
        closeMatch = candidate;
        break;
      }
      if (!closeMatch) {
        throw new XlsxParseError('invalid-xml');
      }
      this.spans.push([tokenEnd, closeMatch.index]);
      this.scanCursor = closeMatch.index + closeMatch[0].length;
      return true;
    }
    this.exhausted = true;
    return false;
  }

  private scanThrough(targetIndex: number): void {
    while (!this.exhausted && this.spans.length <= targetIndex) {
      if (!this.scanOneSpan()) break;
    }
  }

  private async scanThroughAsync(targetIndex: number, signal?: AbortSignal): Promise<void> {
    let sliceStart = nowMs();
    let count = 0;
    while (!this.exhausted && this.spans.length <= targetIndex) {
      throwIfAborted(signal);
      if (!this.scanOneSpan()) break;
      count += 1;
      if (count % 512 === 0 && nowMs() - sliceStart >= ASYNC_TIME_SLICE_MS) {
        await yieldToUiThread(signal);
        sliceStart = nowMs();
      }
    }
  }

  private populateMissing(missing: readonly number[]): ReadonlyMap<number, string> {
    if (!this.xml) return this.cache;
    for (const idx of missing) {
      const span = this.spans[idx];
      if (!span) continue;
      const [start, end] = span;
      this.cache.set(idx, start === end ? '' : extractSharedStringText(this.xml.slice(start, end)));
    }
    return this.cache;
  }

  resolveIndices(needed: ReadonlySet<number>): ReadonlyMap<number, string> {
    if (!this.xml || needed.size === 0) return this.cache;
    let missingMax = -1;
    const missing: number[] = [];
    for (const idx of needed) {
      if (idx >= 0 && !this.cache.has(idx)) {
        missing.push(idx);
        if (idx > missingMax) missingMax = idx;
      }
    }
    if (missing.length === 0) return this.cache;

    this.scanThrough(missingMax);
    return this.populateMissing(missing);
  }

  async resolveIndicesAsync(needed: ReadonlySet<number>, signal?: AbortSignal): Promise<ReadonlyMap<number, string>> {
    if (!this.xml || needed.size === 0) return this.cache;
    let missingMax = -1;
    const missing: number[] = [];
    for (const idx of needed) {
      if (idx >= 0 && !this.cache.has(idx)) {
        missing.push(idx);
        if (idx > missingMax) missingMax = idx;
      }
    }
    if (missing.length === 0) return this.cache;

    await this.scanThroughAsync(missingMax, signal);
    throwIfAborted(signal);
    return this.populateMissing(missing);
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatExcelSerialDate(serial: number, date1904: boolean, kind: 'date' | 'time' | 'datetime'): string {
  if (!Number.isFinite(serial)) return String(serial);
  if (kind === 'time' || (!date1904 && serial >= 0 && serial < 1 && kind === 'datetime')) {
    const totalSeconds = Math.round((((serial % 1) + 1) % 1) * 86400) % 86400;
    const hh = Math.floor(totalSeconds / 3600);
    const mm = Math.floor((totalSeconds % 3600) / 60);
    const ss = totalSeconds % 60;
    return ss === 0 ? `${pad2(hh)}:${pad2(mm)}` : `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`;
  }
  const adjustedDays = date1904
    ? Math.floor(serial) + 1462
    : Math.floor(serial) >= 60
      ? Math.floor(serial)
      : Math.floor(serial) + 1;
  const epochUtcMs = Date.UTC(1899, 11, 30);
  const wholeDayMs = epochUtcMs + adjustedDays * 86_400_000;
  if (kind === 'date') {
    const date = new Date(wholeDayMs);
    return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
  }
  const fraction = serial - Math.floor(serial);
  const totalSeconds = Math.round(fraction * 86400);
  const date = new Date(wholeDayMs + (totalSeconds >= 86400 ? 86_400_000 : 0));
  const dateStr = `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
  if (totalSeconds === 0 || totalSeconds >= 86400) {
    return dateStr;
  }
  const hh = Math.floor(totalSeconds / 3600);
  const mm = Math.floor((totalSeconds % 3600) / 60);
  const ss = totalSeconds % 60;
  const timeStr = ss === 0 ? `${pad2(hh)}:${pad2(mm)}` : `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`;
  return `${dateStr} ${timeStr}`;
}

function formatExcelDuration(serial: number, kind: 'duration-h' | 'duration-m' | 'duration-s'): string {
  if (!Number.isFinite(serial)) return String(serial);
  const sign = serial < 0 ? '-' : '';
  const totalSeconds = Math.round(Math.abs(serial) * 86_400);
  if (kind === 'duration-s') {
    return `${sign}${totalSeconds}`;
  }
  if (kind === 'duration-m') {
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    return `${sign}${mins}:${pad2(secs)}`;
  }
  const hh = Math.floor(totalSeconds / 3600);
  const mm = Math.floor((totalSeconds % 3600) / 60);
  const ss = totalSeconds % 60;
  return ss === 0 ? `${sign}${pad2(hh)}:${pad2(mm)}` : `${sign}${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`;
}

function scaleDecimalBy100(raw: string): string | null {
  const trimmed = raw.trim();
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return null;
  const sign = match[1] === '-' ? '-' : '';
  const intPart = match[2]!;
  const fracPart = match[3] ?? '';
  let shiftedInt: string;
  let shiftedFrac: string;
  if (fracPart.length >= 2) {
    shiftedInt = intPart + fracPart.slice(0, 2);
    shiftedFrac = fracPart.slice(2);
  } else {
    shiftedInt = intPart + fracPart + '0'.repeat(2 - fracPart.length);
    shiftedFrac = '';
  }
  const normalizedInt = shiftedInt.replace(/^0+(?=\d)/, '');
  const normalizedFrac = shiftedFrac.replace(/0+$/, '');
  if (normalizedInt === '0' && normalizedFrac === '') return '0';
  return normalizedFrac ? `${sign}${normalizedInt}.${normalizedFrac}` : `${sign}${normalizedInt}`;
}

function formatNumericValue(raw: string, formatKind: NumFmtKind, date1904: boolean): string {
  const trimmed = raw.trim();
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return raw;
  if (formatKind === 'duration-h' || formatKind === 'duration-m' || formatKind === 'duration-s') {
    return formatExcelDuration(num, formatKind);
  }
  if (formatKind === 'date' || formatKind === 'time' || formatKind === 'datetime') {
    return formatExcelSerialDate(num, date1904, formatKind);
  }
  if (formatKind === 'percent') {
    const exact = scaleDecimalBy100(trimmed);
    if (exact !== null) return `${exact}%`;
    const pct = Object.is(num * 100, -0) ? 0 : num * 100;
    return `${pct}%`;
  }
  if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
    if (num === 0) return '0';
    return trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
  }
  return Object.is(num, -0) ? '0' : String(num);
}

function formatCell(
  cell: Element,
  sharedStrings: ReadonlyMap<number, string>,
  styleFormats: readonly NumFmtKind[],
  date1904: boolean,
  inheritedStyleIdx = -1,
): string {
  const type = cell.getAttribute('t') ?? '';
  const valueEl = directChildrenByLocalName(cell, 'v')[0];
  const formulaEl = directChildrenByLocalName(cell, 'f')[0];
  const rawValue = valueEl?.textContent ?? null;

  if (type === 'inlineStr') {
    const isEl = directChildrenByLocalName(cell, 'is')[0];
    return isEl ? extractRichText(isEl) : '';
  }
  if (rawValue === null && formulaEl?.textContent) {
    return `=${formulaEl.textContent}`;
  }
  if (type === 's') {
    if (rawValue === null || rawValue === '') {
      return formulaEl?.textContent ? `=${formulaEl.textContent}` : '';
    }
    const idx = Number(rawValue);
    if (!Number.isInteger(idx) || idx < 0 || !sharedStrings.has(idx)) {
      throw new XlsxParseError('invalid-xml');
    }
    return sharedStrings.get(idx)!;
  }
  if (type === 'b') {
    if (rawValue === '1') return 'TRUE';
    if (rawValue === '0') return 'FALSE';
    return formulaEl?.textContent ? `=${formulaEl.textContent}` : '';
  }
  if (type === 'e') {
    if (rawValue) return rawValue;
    return formulaEl?.textContent ? `=${formulaEl.textContent}` : '';
  }
  if (type === 'str' || type === 'd') {
    if (rawValue !== null && rawValue !== '') return rawValue;
    if (type === 'd' && formulaEl?.textContent) return `=${formulaEl.textContent}`;
    return rawValue ?? '';
  }
  if (rawValue !== null && rawValue !== '') {
    const explicitStyle = cell.getAttribute('s');
    const styleIdx =
      explicitStyle !== null && explicitStyle !== ''
        ? Number(explicitStyle)
        : inheritedStyleIdx >= 0
          ? inheritedStyleIdx
          : 0;
    const fmt = styleIdx >= 0 && styleIdx < styleFormats.length ? styleFormats[styleIdx]! : 'number';
    return formatNumericValue(rawValue, fmt, date1904);
  }
  if (formulaEl?.textContent) {
    return `=${formulaEl.textContent}`;
  }
  return '';
}

function hasNonEmptyCellPayload(cellEl: Element): boolean {
  const type = cellEl.getAttribute('t') ?? '';
  if (type === 'inlineStr') {
    const isEl = directChildrenByLocalName(cellEl, 'is')[0];
    return isEl ? extractRichText(isEl) !== '' : false;
  }
  const valueEl = directChildrenByLocalName(cellEl, 'v')[0];
  if (valueEl && (valueEl.textContent ?? '') !== '') return true;
  const formulaEl = directChildrenByLocalName(cellEl, 'f')[0];
  return Boolean(formulaEl?.textContent);
}

const WORKSHEET_OPEN_TOKEN_RE =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<((?:[A-Za-z_][\w.-]*:)?worksheet)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
const COLS_OPEN_TOKEN_RE =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<((?:[A-Za-z_][\w.-]*:)?cols)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
const COL_TAG_TOKEN_RE =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<(?:[A-Za-z_][\w.-]*:)?col\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
const COL_MIN_ATTR_RE = /\bmin\s*=\s*["'](\d+)["']/;
const COL_MAX_ATTR_RE = /\bmax\s*=\s*["'](\d+)["']/;
const COL_STYLE_ATTR_RE = /\bstyle\s*=\s*["'](\d+)["']/;
const SHEET_DATA_OPEN_TOKEN_RE =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<((?:[A-Za-z_][\w.-]*:)?sheetData)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
const ROW_TAG_TOKEN_RE =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<((?:[A-Za-z_][\w.-]*:)?row)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
const ROW_CLOSE_TOKEN_RE = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\/(?:[A-Za-z_][\w.-]*:)?row\s*>/g;
const CELL_TAG_TOKEN_RE =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<(?:[A-Za-z_][\w.-]*:)?c\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
const CELL_CLOSE_TOKEN_RE = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\/(?:[A-Za-z_][\w.-]*:)?c\s*>/g;
const ROW_NUM_ATTR_RE = /\br\s*=\s*["'](\d+)["']/;
const ROW_HIDDEN_ATTR_RE = /\bhidden\s*=\s*["'](?:1|true)["']/i;
const CELL_REF_SINGLE_RE = /\br\s*=\s*["']([A-Za-z]+)(\d+)["']/;
const CELL_PAYLOAD_TAG_RE =
  /<(?:[A-Za-z_][\w.-]*:)?(?:v|f|t)(?:\s+(?:[^>"'/]|\/(?!>)|"[^"]*"|'[^']*')*)?>((?:[^<]|<!\[CDATA\[[\s\S]*?\]\]>|<(?!\!\[CDATA\[|\/(?:[A-Za-z_][\w.-]*:)?(?:v|f|t)\s*>))*)<\/(?:[A-Za-z_][\w.-]*:)?(?:v|f|t)\s*>/g;

function execNextNonTrivia(re: RegExp, input: string, startIndex: number): RegExpExecArray | null {
  re.lastIndex = startIndex;
  let match: RegExpExecArray | null;
  while ((match = re.exec(input)) !== null) {
    const token = match[0];
    if (token.startsWith('<!--') || token.startsWith('<![CDATA[')) continue;
    return match;
  }
  return null;
}

function hasRawNonEmptyCellPayload(cellInner: string): boolean {
  const withoutComments = cellInner.includes('<!--')
    ? cellInner.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, (m) => (m.startsWith('<!--') ? '' : m))
    : cellInner;
  const cleaned = withoutComments.includes('rPh')
    ? withoutComments.replace(RPH_OR_CDATA_RE, (m) => (m.startsWith('<![CDATA[') ? m : ''))
    : withoutComments;
  CELL_PAYLOAD_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CELL_PAYLOAD_TAG_RE.exec(cleaned)) !== null) {
    const inner = match[1]!;
    if (!inner) continue;
    if (!inner.includes('<![CDATA[')) return true;
    if (inner.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').length > 0) return true;
  }
  return false;
}

function parseColumnMetadata(xmlBeforeSheetData: string): {
  hiddenCols: Array<[number, number]>;
  colStyles: Array<[number, number, number]>;
} {
  const ranges: Array<[number, number]> = [];
  const colStyles: Array<[number, number, number]> = [];
  let cursor = 0;
  while (cursor < xmlBeforeSheetData.length) {
    const colsOpen = execNextNonTrivia(COLS_OPEN_TOKEN_RE, xmlBeforeSheetData, cursor);
    if (!colsOpen) break;
    const colsTagName = colsOpen[1]!;
    const afterOpen = colsOpen.index + colsOpen[0].length;
    if (/\/\s*>$/.test(colsOpen[0])) {
      cursor = afterOpen;
      continue;
    }
    const escapedTag = colsTagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const closeRe = new RegExp(`<!--[\\s\\S]*?-->|<!\\[CDATA\\[[\\s\\S]*?\\]\\]>|</${escapedTag}\\s*>`, 'g');
    const colsClose = execNextNonTrivia(closeRe, xmlBeforeSheetData, afterOpen);
    if (!colsClose) break;
    const colsBody = xmlBeforeSheetData.slice(afterOpen, colsClose.index);
    cursor = colsClose.index + colsClose[0].length;

    let colCursor = 0;
    while (colCursor < colsBody.length) {
      const colMatch = execNextNonTrivia(COL_TAG_TOKEN_RE, colsBody, colCursor);
      if (!colMatch) break;
      colCursor = colMatch.index + colMatch[0].length;
      const attrs = colMatch[1] ?? '';
      const minMatch = COL_MIN_ATTR_RE.exec(attrs);
      const maxMatch = COL_MAX_ATTR_RE.exec(attrs);
      const minVal = minMatch ? Number(minMatch[1]) : Number.NaN;
      const maxVal = maxMatch ? Number(maxMatch[1]) : minVal;
      if (!Number.isInteger(minVal) || minVal < 1) continue;
      const clampedMin = Math.min(minVal, 16384) - 1;
      const clampedMax = Math.min(Number.isInteger(maxVal) && maxVal >= minVal ? maxVal : minVal, 16384) - 1;
      if (ROW_HIDDEN_ATTR_RE.test(attrs)) {
        ranges.push([clampedMin, clampedMax]);
      }
      const styleMatch = COL_STYLE_ATTR_RE.exec(attrs);
      if (styleMatch) {
        const styleIdx = Number(styleMatch[1]);
        if (Number.isInteger(styleIdx) && styleIdx >= 0) {
          colStyles.push([clampedMin, clampedMax, styleIdx]);
        }
      }
    }
  }
  if (ranges.length <= 1) return { hiddenCols: ranges, colStyles };
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [ranges[0]!];
  for (let i = 1; i < ranges.length; i += 1) {
    const [start, end] = ranges[i]!;
    const last = merged[merged.length - 1]!;
    if (start <= last[1] + 1) {
      if (end > last[1]) last[1] = end;
    } else {
      merged.push([start, end]);
    }
  }
  return { hiddenCols: merged, colStyles };
}

function lookupColumnStyle(colIdx: number, colStyles: ReadonlyArray<readonly [number, number, number]>): number {
  for (let i = colStyles.length - 1; i >= 0; i -= 1) {
    const [start, end, styleIdx] = colStyles[i]!;
    if (colIdx >= start && colIdx <= end) return styleIdx;
  }
  return -1;
}

function isColHidden(colIdx: number, hiddenCols: ReadonlyArray<readonly [number, number]>): boolean {
  for (let i = 0; i < hiddenCols.length; i += 1) {
    const [start, end] = hiddenCols[i]!;
    if (colIdx < start) return false;
    if (colIdx <= end) return true;
  }
  return false;
}

function countHiddenColsBefore(colIdx: number, hiddenCols: ReadonlyArray<readonly [number, number]>): number {
  let count = 0;
  for (let i = 0; i < hiddenCols.length; i += 1) {
    const [start, end] = hiddenCols[i]!;
    if (start >= colIdx) break;
    count += Math.min(end, colIdx - 1) - start + 1;
  }
  return count;
}

interface WorksheetSliceContext {
  wsOpenTag: string;
  wsTagName: string;
  sheetDataOpenTag: string;
  sheetDataTagName: string;
  body: string;
  keptRowChunks: string[];
  keptCellCount: number;
  hiddenRows: Set<number>;
  hiddenCols: ReadonlyArray<readonly [number, number]>;
  colStyles: ReadonlyArray<readonly [number, number, number]>;
  scannedMaxRow: number;
  scannedMaxCol: number;
  nextRowNum: number;
  cursor: number;
}

interface WorksheetSliceResult {
  boundedXml: string;
  scannedMaxRow: number;
  scannedMaxCol: number;
  hiddenRows: ReadonlySet<number>;
  hiddenCols: ReadonlyArray<readonly [number, number]>;
  colStyles: ReadonlyArray<readonly [number, number, number]>;
}

function initWorksheetSlice(xml: string):
  | { kind: 'none' }
  | { kind: 'empty'; result: WorksheetSliceResult }
  | { kind: 'body'; ctx: WorksheetSliceContext } {
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new XlsxParseError('invalid-xml');
  }
  const worksheetOpen = execNextNonTrivia(WORKSHEET_OPEN_TOKEN_RE, xml, 0);
  if (!worksheetOpen) return { kind: 'none' };
  const afterWsOpen = worksheetOpen.index + worksheetOpen[0].length;
  const sheetDataOpen = execNextNonTrivia(SHEET_DATA_OPEN_TOKEN_RE, xml, afterWsOpen);
  if (!sheetDataOpen) return { kind: 'none' };
  const { hiddenCols, colStyles } = parseColumnMetadata(xml.slice(afterWsOpen, sheetDataOpen.index));
  const wsTagName = worksheetOpen[1]!;
  const sheetDataTagName = sheetDataOpen[1]!;
  const openEnd = sheetDataOpen.index + sheetDataOpen[0].length;
  if (/\/\s*>$/.test(sheetDataOpen[0])) {
    return {
      kind: 'empty',
      result: {
        boundedXml: `${worksheetOpen[0]}${sheetDataOpen[0]}</${wsTagName}>`,
        scannedMaxRow: 0,
        scannedMaxCol: 0,
        hiddenRows: new Set<number>(),
        hiddenCols,
        colStyles,
      },
    };
  }
  const escapedTag = sheetDataTagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const closeRe = new RegExp(`<!--[\\s\\S]*?-->|<!\\[CDATA\\[[\\s\\S]*?\\]\\]>|</${escapedTag}\\s*>`, 'g');
  const closeMatch = execNextNonTrivia(closeRe, xml, openEnd);
  if (!closeMatch) {
    throw new XlsxParseError('invalid-xml');
  }
  return {
    kind: 'body',
    ctx: {
      wsOpenTag: worksheetOpen[0],
      wsTagName,
      sheetDataOpenTag: sheetDataOpen[0],
      sheetDataTagName,
      body: xml.slice(openEnd, closeMatch.index),
      keptRowChunks: [],
      keptCellCount: 0,
      hiddenRows: new Set<number>(),
      hiddenCols,
      colStyles,
      scannedMaxRow: 0,
      scannedMaxCol: 0,
      nextRowNum: 1,
      cursor: 0,
    },
  };
}

function stepWorksheetRow(ctx: WorksheetSliceContext): boolean {
  const { body } = ctx;
  if (ctx.cursor >= body.length) return false;
  const openMatch = execNextNonTrivia(ROW_TAG_TOKEN_RE, body, ctx.cursor);
  if (!openMatch) {
    ctx.cursor = body.length;
    return false;
  }
  const rawRowTag = openMatch[0];
  const rowTagName = openMatch[1]!;
  const attrs = openMatch[2] ?? '';
  const selfClosing = /\/\s*>$/.test(rawRowTag);
  const rMatch = ROW_NUM_ATTR_RE.exec(attrs);
  const parsedNum = rMatch ? Number(rMatch[1]) : Number.NaN;
  const rowNum = Number.isInteger(parsedNum) && parsedNum > 0 ? parsedNum : ctx.nextRowNum;
  ctx.nextRowNum = rowNum + 1;
  const rowHidden = ROW_HIDDEN_ATTR_RE.test(attrs);
  if (rowHidden) {
    ctx.hiddenRows.add(rowNum);
  }

  if (selfClosing) {
    ctx.cursor = openMatch.index + rawRowTag.length;
    return true;
  }
  const closeRow = execNextNonTrivia(ROW_CLOSE_TOKEN_RE, body, openMatch.index + rawRowTag.length);
  if (!closeRow) {
    throw new XlsxParseError('invalid-xml');
  }
  const rowInnerStart = openMatch.index + rawRowTag.length;
  const rowInnerEnd = closeRow.index;
  ctx.cursor = closeRow.index + closeRow[0].length;
  if (rowHidden) {
    return true;
  }

  const rowInner = body.slice(rowInnerStart, rowInnerEnd);
  const keptRowCells: string[] = [];
  let nextColIdx = 0;
  let cellCursor = 0;
  while (cellCursor < rowInner.length) {
    const cellOpen = execNextNonTrivia(CELL_TAG_TOKEN_RE, rowInner, cellCursor);
    if (!cellOpen) break;
    const rawCellTag = cellOpen[0];
    const cellAttrs = cellOpen[1] ?? '';
    const cellSelfClosing = /\/\s*>$/.test(rawCellTag);
    const refMatch = CELL_REF_SINGLE_RE.exec(cellAttrs);
    let colIdx = nextColIdx;
    let cellRow = rowNum;
    if (refMatch) {
      const parsedCol = columnLettersToIndex(refMatch[1]!);
      const parsedRow = Number(refMatch[2]);
      if (parsedCol >= 0) colIdx = parsedCol;
      if (Number.isInteger(parsedRow) && parsedRow > 0) cellRow = parsedRow;
    }
    nextColIdx = colIdx + 1;

    if (cellSelfClosing) {
      cellCursor = cellOpen.index + rawCellTag.length;
      continue;
    }
    const cellClose = execNextNonTrivia(CELL_CLOSE_TOKEN_RE, rowInner, cellOpen.index + rawCellTag.length);
    if (!cellClose) {
      throw new XlsxParseError('invalid-xml');
    }
    const cellEnd = cellClose.index + cellClose[0].length;
    cellCursor = cellEnd;

    const cellInner = rowInner.slice(cellOpen.index + rawCellTag.length, cellClose.index);
    if (!hasRawNonEmptyCellPayload(cellInner)) continue;
    if (isColHidden(colIdx, ctx.hiddenCols)) continue;

    if (cellRow > ctx.scannedMaxRow) ctx.scannedMaxRow = cellRow;
    if (colIdx + 1 > ctx.scannedMaxCol) ctx.scannedMaxCol = colIdx + 1;

    const visibleOrdinal = cellRow - ctx.hiddenRows.size;
    const visibleColOrdinal = colIdx - countHiddenColsBefore(colIdx, ctx.hiddenCols);
    if (visibleOrdinal <= TABLE_MAX_ROWS && visibleColOrdinal < TABLE_MAX_COLUMNS && ctx.keptCellCount < TABLE_MAX_CELLS) {
      if (refMatch) {
        keptRowCells.push(rowInner.slice(cellOpen.index, cellEnd));
      } else {
        const explicitRef = `${columnIndexToLabel(colIdx)}${cellRow}`;
        const openTagWithRef = rawCellTag.replace(/>$/, ` r="${explicitRef}">`);
        keptRowCells.push(`${openTagWithRef}${cellInner}${cellClose[0]}`);
      }
      ctx.keptCellCount += 1;
    }
  }

  if (keptRowCells.length > 0) {
    const rowOpenTag = rMatch ? rawRowTag : rawRowTag.replace(/>$/, ` r="${rowNum}">`);
    ctx.keptRowChunks.push(`${rowOpenTag}${keptRowCells.join('')}</${rowTagName}>`);
  }
  return true;
}

function finalizeWorksheetSlice(ctx: WorksheetSliceContext): WorksheetSliceResult {
  return {
    boundedXml: `${ctx.wsOpenTag}${ctx.sheetDataOpenTag}${ctx.keptRowChunks.join('')}</${ctx.sheetDataTagName}></${ctx.wsTagName}>`,
    scannedMaxRow: ctx.scannedMaxRow,
    scannedMaxCol: ctx.scannedMaxCol,
    hiddenRows: ctx.hiddenRows,
    hiddenCols: ctx.hiddenCols,
    colStyles: ctx.colStyles,
  };
}

function sliceBoundedWorksheetXml(xml: string): WorksheetSliceResult | null {
  const init = initWorksheetSlice(xml);
  if (init.kind === 'none') return null;
  if (init.kind === 'empty') return init.result;
  while (stepWorksheetRow(init.ctx)) {
    continue;
  }
  return finalizeWorksheetSlice(init.ctx);
}

async function sliceBoundedWorksheetXmlAsync(
  xml: string,
  signal?: AbortSignal,
): Promise<WorksheetSliceResult | null> {
  throwIfAborted(signal);
  const init = initWorksheetSlice(xml);
  if (init.kind === 'none') return null;
  if (init.kind === 'empty') return init.result;
  let sliceStart = nowMs();
  let rowsProcessed = 0;
  while (stepWorksheetRow(init.ctx)) {
    rowsProcessed += 1;
    if (rowsProcessed % 256 === 0 && nowMs() - sliceStart >= ASYNC_TIME_SLICE_MS) {
      await yieldToUiThread(signal);
      sliceStart = nowMs();
    }
  }
  return finalizeWorksheetSlice(init.ctx);
}

function emptySheetData(name: string, sheetIndex: number): XlsxSheetData {
  return {
    name,
    sheetIndex,
    headers: [],
    rows: [],
    rowNumbers: [],
    totalRows: 0,
    totalColumns: 0,
    truncatedRows: false,
    truncatedColumns: false,
    numeric: [],
  };
}

function collectNeededSharedIndices(rowElements: readonly Element[]): Set<number> {
  const needed = new Set<number>();
  for (const rowEl of rowElements) {
    for (const cellEl of directChildrenByLocalName(rowEl, 'c')) {
      if (cellEl.getAttribute('t') !== 's') continue;
      const vText = directChildrenByLocalName(cellEl, 'v')[0]?.textContent;
      if (vText !== null && vText !== undefined && vText !== '') {
        const idx = Number(vText);
        if (Number.isInteger(idx) && idx >= 0) needed.add(idx);
      }
    }
  }
  return needed;
}

function buildParsedSheetData(
  rowElements: readonly Element[],
  sliced: {
    scannedMaxRow: number;
    scannedMaxCol: number;
    hiddenRows: ReadonlySet<number>;
    hiddenCols: ReadonlyArray<readonly [number, number]>;
    colStyles: ReadonlyArray<readonly [number, number, number]>;
  },
  name: string,
  sheetIndex: number,
  resolvedStrings: ReadonlyMap<number, string>,
  styleFormats: readonly NumFmtKind[],
  date1904: boolean,
): XlsxSheetData {
  const parsedRows = new Map<number, Map<number, string>>();
  let maxRow = sliced.scannedMaxRow;
  let maxCol = sliced.scannedMaxCol;
  let nextRowNum = 1;

  for (const rowEl of rowElements) {
    const rAttr = Number(rowEl.getAttribute('r'));
    const rowNum = Number.isInteger(rAttr) && rAttr > 0 ? rAttr : nextRowNum;
    nextRowNum = rowNum + 1;
    const hiddenAttr = rowEl.getAttribute('hidden')?.trim().toLowerCase();
    if (hiddenAttr === '1' || hiddenAttr === 'true' || sliced.hiddenRows.has(rowNum)) {
      continue;
    }
    const customFmtAttr = rowEl.getAttribute('customFormat')?.trim().toLowerCase();
    const rowStyleAttr = rowEl.getAttribute('s');
    const rowStyleIdx =
      (customFmtAttr === '1' || customFmtAttr === 'true') && rowStyleAttr !== null && rowStyleAttr !== ''
        ? Number(rowStyleAttr)
        : -1;
    let nextColIdx = 0;

    for (const cellEl of directChildrenByLocalName(rowEl, 'c')) {
      const ref = cellEl.getAttribute('r');
      let colIdx = nextColIdx;
      let cellRow = rowNum;
      if (ref) {
        const match = CELL_REF_RE.exec(ref);
        if (match) {
          const parsedCol = columnLettersToIndex(match[1]!);
          const parsedRow = Number(match[2]);
          if (parsedCol >= 0) colIdx = parsedCol;
          if (Number.isInteger(parsedRow) && parsedRow > 0) cellRow = parsedRow;
        }
      }
      nextColIdx = colIdx + 1;
      if (isColHidden(colIdx, sliced.hiddenCols)) continue;

      const visibleColOrdinal = colIdx - countHiddenColsBefore(colIdx, sliced.hiddenCols);
      if (visibleColOrdinal >= TABLE_MAX_COLUMNS) {
        if (hasNonEmptyCellPayload(cellEl)) {
          if (cellRow > maxRow) maxRow = cellRow;
          if (colIdx + 1 > maxCol) maxCol = colIdx + 1;
        }
        continue;
      }

      const inheritedStyleIdx =
        Number.isInteger(rowStyleIdx) && rowStyleIdx >= 0
          ? rowStyleIdx
          : lookupColumnStyle(colIdx, sliced.colStyles);
      const rawText = formatCell(cellEl, resolvedStrings, styleFormats, date1904, inheritedStyleIdx);
      if (rawText === '') continue;
      const text = rawText.length > XLSX_MAX_CELL_CHARS ? `${rawText.slice(0, XLSX_MAX_CELL_CHARS)}…` : rawText;

      if (cellRow > maxRow) maxRow = cellRow;
      if (colIdx + 1 > maxCol) maxCol = colIdx + 1;

      let rowCells = parsedRows.get(cellRow);
      if (!rowCells) {
        rowCells = new Map<number, string>();
        parsedRows.set(cellRow, rowCells);
      }
      rowCells.set(colIdx, text);
    }
  }

  if (maxRow === 0 || maxCol === 0) {
    return emptySheetData(name, sheetIndex);
  }

  let hiddenWithinMax = 0;
  for (const hiddenRow of sliced.hiddenRows) {
    if (hiddenRow >= 1 && hiddenRow <= maxRow) hiddenWithinMax += 1;
  }
  const visibleTotalRows = Math.max(0, maxRow - hiddenWithinMax);
  const visibleTotalCols = Math.max(0, maxCol - countHiddenColsBefore(maxCol, sliced.hiddenCols));
  if (visibleTotalRows === 0 || visibleTotalCols === 0) {
    return emptySheetData(name, sheetIndex);
  }

  const visibleColIndices: number[] = [];
  for (let col = 0; col < maxCol && visibleColIndices.length < TABLE_MAX_COLUMNS; col += 1) {
    if (!isColHidden(col, sliced.hiddenCols)) visibleColIndices.push(col);
  }
  const shownCols = visibleColIndices.length;
  const rowBudget = Math.min(TABLE_MAX_ROWS, Math.max(1, Math.floor(TABLE_MAX_CELLS / Math.max(1, shownCols))));
  const headers = visibleColIndices.map((col) => columnIndexToLabel(col));
  const rows: string[][] = [];
  const rowNumbers: number[] = [];
  let renderedChars = 0;

  for (let r = 1; r <= maxRow && rows.length < rowBudget; r += 1) {
    if (sliced.hiddenRows.has(r)) continue;
    const rowCells = parsedRows.get(r);
    const out = new Array<string>(shownCols).fill('');
    let rowChars = 0;
    if (rowCells) {
      for (let i = 0; i < shownCols; i += 1) {
        const value = rowCells.get(visibleColIndices[i]!);
        if (value !== undefined) {
          out[i] = value;
          rowChars += value.length;
        }
      }
    }
    if (rows.length > 0 && renderedChars + rowChars > XLSX_MAX_RENDERED_CHARS) {
      break;
    }
    renderedChars += rowChars;
    rows.push(out);
    rowNumbers.push(r);
  }

  const numeric = headers.map((_, col) => {
    let filled = 0;
    for (const row of rows) {
      const value = row[col]!.trim();
      if (!value) continue;
      if (!NUMERIC_DISPLAY_RE.test(value) || !/\d/.test(value)) return false;
      filled += 1;
    }
    return filled > 0;
  });

  return {
    name,
    sheetIndex,
    headers,
    rows,
    rowNumbers,
    totalRows: visibleTotalRows,
    totalColumns: visibleTotalCols,
    truncatedRows: visibleTotalRows > rows.length,
    truncatedColumns: visibleTotalCols > shownCols,
    numeric,
  };
}

function parseSheetXml(
  xml: string,
  name: string,
  sheetIndex: number,
  sharedStrings: LazySharedStrings,
  styleFormats: readonly NumFmtKind[],
  date1904: boolean,
): XlsxSheetData {
  const sliced = sliceBoundedWorksheetXml(xml);
  if (!sliced) {
    const doc = parseXmlDocument(xml);
    if (doc.documentElement.localName !== 'worksheet') {
      throw new XlsxParseError('invalid-xml');
    }
    return emptySheetData(name, sheetIndex);
  }
  const doc = parseXmlDocument(sliced.boundedXml);
  const sheetData = elementsByLocalName(doc, 'sheetData')[0];
  if (!sheetData) return emptySheetData(name, sheetIndex);
  const rowElements = directChildrenByLocalName(sheetData, 'row');
  const resolvedStrings = sharedStrings.resolveIndices(collectNeededSharedIndices(rowElements));
  return buildParsedSheetData(rowElements, sliced, name, sheetIndex, resolvedStrings, styleFormats, date1904);
}

async function parseSheetXmlAsync(
  xml: string,
  name: string,
  sheetIndex: number,
  sharedStrings: LazySharedStrings,
  styleFormats: readonly NumFmtKind[],
  date1904: boolean,
  signal?: AbortSignal,
): Promise<XlsxSheetData> {
  const sliced = await sliceBoundedWorksheetXmlAsync(xml, signal);
  if (!sliced) {
    const doc = parseXmlDocument(xml);
    if (doc.documentElement.localName !== 'worksheet') {
      throw new XlsxParseError('invalid-xml');
    }
    return emptySheetData(name, sheetIndex);
  }
  await yieldToUiThread(signal);
  const doc = parseXmlDocument(sliced.boundedXml);
  const sheetData = elementsByLocalName(doc, 'sheetData')[0];
  if (!sheetData) return emptySheetData(name, sheetIndex);
  const rowElements = directChildrenByLocalName(sheetData, 'row');
  const resolvedStrings = await sharedStrings.resolveIndicesAsync(collectNeededSharedIndices(rowElements), signal);
  throwIfAborted(signal);
  return buildParsedSheetData(rowElements, sliced, name, sheetIndex, resolvedStrings, styleFormats, date1904);
}

function isUnsupportedSheetRelType(relType: string | undefined, targetPath: string): boolean {
  if (relType) {
    return !relType.endsWith('/worksheet');
  }
  const lower = targetPath.toLowerCase();
  return lower.includes('/chartsheets/') || lower.includes('/dialogsheets/') || lower.includes('/macrosheets/');
}

function buildWorkbookMetadata(
  workbookXml: string,
  relsXml: string | null,
  entries: ReadonlyMap<string, ZipEntry>,
): { date1904: boolean; descriptors: SheetDescriptor[]; sharedStringsPath: string; stylesPath: string } {
  const workbookDoc = parseXmlDocument(workbookXml);
  const workbookPr = elementsByLocalName(workbookDoc, 'workbookPr')[0];
  const date1904Raw = workbookPr?.getAttribute('date1904')?.trim().toLowerCase();
  const date1904 = date1904Raw === '1' || date1904Raw === 'true';

  const relTargets = new Map<string, string>();
  const relTypes = new Map<string, string>();
  let sharedStringsPath = 'xl/sharedStrings.xml';
  let stylesPath = 'xl/styles.xml';
  if (relsXml) {
    const relsDoc = parseXmlDocument(relsXml);
    for (const rel of elementsByLocalName(relsDoc, 'Relationship')) {
      const id = rel.getAttribute('Id');
      const target = rel.getAttribute('Target');
      const type = (rel.getAttribute('Type') ?? '').trim().toLowerCase();
      const resolved = target ? resolveWorkbookTarget(target) : null;
      if (id && resolved) {
        relTargets.set(id, resolved);
        if (type) relTypes.set(id, type);
      }
      if (resolved && type.endsWith('/sharedstrings')) {
        sharedStringsPath = resolved;
      } else if (resolved && type.endsWith('/styles')) {
        stylesPath = resolved;
      }
    }
  }

  const allSheets: Array<SheetDescriptor & { hidden: boolean }> = [];
  for (const sheetEl of elementsByLocalName(workbookDoc, 'sheet')) {
    const name = sheetEl.getAttribute('name') || `Sheet ${allSheets.length + 1}`;
    const relId = attrByLocalName(sheetEl, 'id');
    const targetPath = (relId && relTargets.get(relId)) || `xl/worksheets/sheet${allSheets.length + 1}.xml`;
    const relType = relId ? relTypes.get(relId) : undefined;
    if (isUnsupportedSheetRelType(relType, targetPath)) {
      continue;
    }
    const state = sheetEl.getAttribute('state')?.toLowerCase();
    const hidden = state === 'hidden' || state === 'veryhidden';
    if (entries.has(targetPath.toLowerCase())) {
      allSheets.push({ name, targetPath, hidden });
    }
  }
  const visibleSheets = allSheets.filter((s) => !s.hidden);
  if (visibleSheets.length === 0) {
    throw new XlsxParseError('no-worksheets');
  }
  return { date1904, descriptors: visibleSheets, sharedStringsPath, stylesPath };
}

function createWorkbookHandle(
  bytes: Uint8Array,
  entries: ReadonlyMap<string, ZipEntry>,
  budget: InflateBudget,
  descriptors: readonly SheetDescriptor[],
  sharedStrings: LazySharedStrings,
  styleFormats: readonly NumFmtKind[],
  date1904: boolean,
): XlsxWorkbook {
  const sheetCache = new Map<number, XlsxSheetData>();
  return {
    sheetNames: descriptors.map((d) => d.name),
    readSheet(sheetIndex: number): XlsxSheetData {
      const clamped = Math.max(0, Math.min(descriptors.length - 1, Math.trunc(sheetIndex)));
      const cached = sheetCache.get(clamped);
      if (cached) return cached;
      const descriptor = descriptors[clamped]!;
      const loaded = readZipEntryWithSize(bytes, entries, descriptor.targetPath, budget);
      if (!loaded) {
        throw new XlsxParseError('no-worksheets');
      }
      const parsed = parseSheetXml(loaded.text, descriptor.name, clamped, sharedStrings, styleFormats, date1904);
      budget.remaining = Math.max(0, budget.remaining - loaded.byteLength);
      sheetCache.set(clamped, parsed);
      return parsed;
    },
    async readSheetAsync(sheetIndex: number, signal?: AbortSignal): Promise<XlsxSheetData> {
      throwIfAborted(signal);
      const clamped = Math.max(0, Math.min(descriptors.length - 1, Math.trunc(sheetIndex)));
      const cached = sheetCache.get(clamped);
      if (cached) return cached;
      const descriptor = descriptors[clamped]!;
      const loaded = await readZipEntryWithSizeAsync(bytes, entries, descriptor.targetPath, budget, signal);
      if (!loaded) {
        throw new XlsxParseError('no-worksheets');
      }
      const parsed = await parseSheetXmlAsync(
        loaded.text,
        descriptor.name,
        clamped,
        sharedStrings,
        styleFormats,
        date1904,
        signal,
      );
      throwIfAborted(signal);
      if (!sheetCache.has(clamped)) {
        budget.remaining = Math.max(0, budget.remaining - loaded.byteLength);
        sheetCache.set(clamped, parsed);
      }
      return sheetCache.get(clamped)!;
    },
  };
}

export function parseXlsxWorkbook(bytes: Uint8Array): XlsxWorkbook {
  const entries = indexZipEntries(bytes);
  const budget: InflateBudget = { remaining: XLSX_MAX_TOTAL_UNCOMPRESSED_BYTES };

  const workbookXml = readZipEntryText(bytes, entries, 'xl/workbook.xml', budget);
  if (!workbookXml) {
    throw new XlsxParseError('no-worksheets');
  }
  const relsXml = readZipEntryText(bytes, entries, 'xl/_rels/workbook.xml.rels', budget);
  const { date1904, descriptors, sharedStringsPath, stylesPath } = buildWorkbookMetadata(workbookXml, relsXml, entries);
  const sharedStrings = new LazySharedStrings(
    readZipEntryText(bytes, entries, sharedStringsPath, budget) ??
      (sharedStringsPath !== 'xl/sharedStrings.xml'
        ? readZipEntryText(bytes, entries, 'xl/sharedStrings.xml', budget)
        : null),
  );
  const styleFormats = parseStyleFormats(
    readZipEntryText(bytes, entries, stylesPath, budget) ??
      (stylesPath !== 'xl/styles.xml' ? readZipEntryText(bytes, entries, 'xl/styles.xml', budget) : null),
  );
  return createWorkbookHandle(bytes, entries, budget, descriptors, sharedStrings, styleFormats, date1904);
}

export async function parseXlsxWorkbookAsync(bytes: Uint8Array, signal?: AbortSignal): Promise<XlsxWorkbook> {
  throwIfAborted(signal);
  const entries = indexZipEntries(bytes);
  const budget: InflateBudget = { remaining: XLSX_MAX_TOTAL_UNCOMPRESSED_BYTES };

  const workbookXml = await readZipEntryTextAsync(bytes, entries, 'xl/workbook.xml', budget, signal);
  if (!workbookXml) {
    throw new XlsxParseError('no-worksheets');
  }
  const relsXml = await readZipEntryTextAsync(bytes, entries, 'xl/_rels/workbook.xml.rels', budget, signal);
  const { date1904, descriptors, sharedStringsPath, stylesPath } = buildWorkbookMetadata(workbookXml, relsXml, entries);
  const sharedStringsXml =
    (await readZipEntryTextAsync(bytes, entries, sharedStringsPath, budget, signal)) ??
    (sharedStringsPath !== 'xl/sharedStrings.xml'
      ? await readZipEntryTextAsync(bytes, entries, 'xl/sharedStrings.xml', budget, signal)
      : null);
  const stylesXml =
    (await readZipEntryTextAsync(bytes, entries, stylesPath, budget, signal)) ??
    (stylesPath !== 'xl/styles.xml' ? await readZipEntryTextAsync(bytes, entries, 'xl/styles.xml', budget, signal) : null);
  const sharedStrings = new LazySharedStrings(sharedStringsXml);
  const styleFormats = parseStyleFormats(stylesXml);
  throwIfAborted(signal);
  return createWorkbookHandle(bytes, entries, budget, descriptors, sharedStrings, styleFormats, date1904);
}
