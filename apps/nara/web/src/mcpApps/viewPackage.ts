import { ViewPackageCache, type ViewPackageIdentity } from '@cindy/device-link';
import {
  decodeAssetPath,
  MCP_APP_VIEW_PACKAGE_BLOCK_BYTES,
  MCP_APP_VIEW_PACKAGE_MAX_BYTES,
  pluginAssetType,
  type McpAppViewPackage,
} from '@cindy/maker-shared/mcp-apps';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { Inflate } from 'pako';

const BLOCK_BYTES = 512;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_CONTENTS_BYTES = 8 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 10 * 1024 * 1024;
const MAX_FILES = 512;

const invalidPackage = () => new Error('MCP_APP_INVALID_VIEW_PACKAGE');

export interface BrowserViewPackage {
  html: string;
  entry: string;
  files: ReadonlyMap<string, Uint8Array>;
  size: number;
}

function isSafeArchivePath(name: string): boolean {
  if (!name) return false;
  return name === decodeAssetPath(name.split('/').map(encodeURIComponent).join('/'));
}

export function decodeBase64Bytes(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function assertBrowserViewPackage(value: McpAppViewPackage): void {
  if (
    value.format !== 'tar+gzip' ||
    !Number.isSafeInteger(value.size) ||
    value.size < 1 ||
    value.size > MCP_APP_VIEW_PACKAGE_MAX_BYTES ||
    typeof value.entry !== 'string' ||
    !isSafeArchivePath(value.entry) ||
    !/\.html?$/i.test(value.entry) ||
    typeof value.ticket !== 'string' ||
    !/^[a-f0-9-]{36}$/i.test(value.ticket) ||
    typeof value.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.sha256) ||
    typeof value.installSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.installSha256)
  ) {
    throw invalidPackage();
  }
}

function concatenateChunks(chunks: readonly Uint8Array[], expectedLength: number): Uint8Array {
  const result = new Uint8Array(expectedLength);
  let offset = 0;
  for (const chunk of chunks) {
    if (chunk.length > expectedLength - offset) throw invalidPackage();
    result.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== expectedLength) throw invalidPackage();
  return result;
}

function inflateGzipArchive(bytes: Uint8Array): Uint8Array {
  const inflate = new Inflate({ windowBits: 31 });
  const chunks: Uint8Array[] = [];
  let length = 0;
  inflate.onData = (chunk) => {
    if (!(chunk instanceof Uint8Array) || chunk.length > MAX_ARCHIVE_BYTES - length) {
      throw invalidPackage();
    }
    chunks.push(chunk);
    length += chunk.length;
  };
  if (!inflate.push(bytes, true) || inflate.err || length < 2 * BLOCK_BYTES) {
    throw invalidPackage();
  }
  return concatenateChunks(chunks, length);
}

function readHeaderField(
  header: Uint8Array,
  start: number,
  end: number,
  decoder: TextDecoder,
): string {
  const slice = header.subarray(start, end);
  const terminator = slice.indexOf(0);
  return decoder.decode(terminator === -1 ? slice : slice.subarray(0, terminator));
}

function parseOctalField(value: string): number {
  const trimmed = value.trim();
  if (!/^[0-7]+$/.test(trimmed)) throw invalidPackage();
  return parseInt(trimmed, 8);
}

function parsePaxPath(data: Uint8Array, decoder: TextDecoder): string {
  const record = decoder.decode(data);
  const match = /^(\d{1,4}) path=([^\r\n]+)\n$/.exec(record);
  if (!match || Number(match[1]) !== data.length || !isSafeArchivePath(match[2]!)) {
    throw invalidPackage();
  }
  return match[2]!;
}

function readTarArchive(archive: Uint8Array, description: ViewPackageIdentity): BrowserViewPackage {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const files = new Map<string, Uint8Array>();
  const names = new Set<string>();
  let total = 0;
  let offset = 0;
  let extendedPath: string | undefined;

  while (offset + 2 * BLOCK_BYTES <= archive.length) {
    const header = archive.subarray(offset, offset + BLOCK_BYTES);
    if (header.every((byte) => byte === 0)) {
      if (
        extendedPath ||
        archive.length % BLOCK_BYTES !== 0 ||
        archive.subarray(offset).some((byte) => byte !== 0)
      ) {
        throw invalidPackage();
      }
      const entryBytes = files.get(description.entry);
      if (!entryBytes) throw invalidPackage();
      files.delete(description.entry);
      const html = decoder.decode(entryBytes);
      let retainedBytes = 0;
      for (const fileBytes of files.values()) retainedBytes += fileBytes.length;
      return {
        html,
        entry: description.entry,
        files,
        size: retainedBytes + html.length * 2,
      };
    }

    let checksum = 0;
    for (let i = 0; i < header.length; i += 1) {
      checksum += i >= 148 && i < 156 ? 32 : header[i]!;
    }
    if (
      readHeaderField(header, 257, 263, decoder) !== 'ustar' ||
      parseOctalField(readHeaderField(header, 148, 156, decoder)) !== checksum
    ) {
      throw invalidPackage();
    }

    const size = parseOctalField(readHeaderField(header, 124, 136, decoder));
    const start = offset + BLOCK_BYTES;
    offset = start + Math.ceil(size / BLOCK_BYTES) * BLOCK_BYTES;
    if (offset > archive.length - 2 * BLOCK_BYTES) throw invalidPackage();
    const data = archive.subarray(start, start + size);
    const kind = header[156];

    if (kind === 120) {
      if (extendedPath || size > 2048) throw invalidPackage();
      extendedPath = parsePaxPath(data, decoder);
      continue;
    }

    const prefix = extendedPath ? '' : readHeaderField(header, 345, 500, decoder);
    const name =
      extendedPath ?? (prefix ? `${prefix}/` : '') + readHeaderField(header, 0, 100, decoder);
    extendedPath = undefined;

    const canonical = name.normalize('NFKC').toUpperCase();
    if (
      kind !== 48 ||
      !isSafeArchivePath(name) ||
      names.has(canonical) ||
      names.size >= MAX_FILES ||
      size > MAX_FILE_BYTES ||
      total + size > MAX_CONTENTS_BYTES ||
      (name === description.entry ? !/\.html?$/i.test(name) : !pluginAssetType(name))
    ) {
      throw invalidPackage();
    }
    names.add(canonical);
    files.set(name, data.slice());
    total += size;
  }

  throw invalidPackage();
}

export async function unpackBrowserViewPackage(
  description: ViewPackageIdentity,
  chunks: readonly Uint8Array[],
): Promise<BrowserViewPackage> {
  try {
    if (
      !Number.isSafeInteger(description.size) ||
      description.size < 1 ||
      description.size > MCP_APP_VIEW_PACKAGE_MAX_BYTES
    ) {
      throw invalidPackage();
    }
    const bytes = concatenateChunks(chunks, description.size);
    if (
      bytes[0] !== 0x1f ||
      bytes[1] !== 0x8b ||
      bytesToHex(sha256(bytes)) !== description.sha256
    ) {
      throw invalidPackage();
    }
    return readTarArchive(inflateGzipArchive(bytes), description);
  } catch {
    throw invalidPackage();
  }
}

export const browserViewPackages = new ViewPackageCache<BrowserViewPackage>(
  MCP_APP_VIEW_PACKAGE_BLOCK_BYTES,
  decodeBase64Bytes,
  unpackBrowserViewPackage,
);
