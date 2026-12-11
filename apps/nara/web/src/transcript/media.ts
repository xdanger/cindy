import {
  extractPayloadToolResultFiles,
  extractPayloadToolResultMedia,
  parseToolResultPayload,
} from '@cindy/maker-shared/payload-summary';
import { generatedImageStepImages } from '@cindy/maker-shared/tool-process-media';
import { asRecord } from '../record';
import { basenameOf, isToolResultWrapper, readPositiveNumber, readString } from './contentParsing';
import type {
  ActivityStep,
  TranscriptToolMedia,
  TranscriptUserFile,
  TranscriptUserImage,
} from './types';

const STRUCTURED_TOOL_MEDIA_KEYS = [
  'xdt_image_url',
  'xdt_image_urls',
  'xdt_video_url',
  'xdt_video_urls',
  'xdt_audio_tracks',
  '_xdt_audio_tracks',
  'xdt_audio_urls',
  'xdt_media_produced',
  '_xdt_model_files',
] as const;

const SAFE_INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
]);

const INLINE_MIME_EXT: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
};

const ACP_CODING_TOOL_TITLE_RE =
  /^(?:read|edit|write|view|run|command|exec|bash|shell|terminal|search|grep|glob|find|list|delete|move|manage|apply|patch|diff|git|pnpm|npm|yarn|codex|rg|fd|eza)\s/i;

export function isCodingOrShellTool(
  step: ActivityStep | undefined,
  rawToolName?: string,
): boolean {
  if (!step) return false;
  if (step.category !== 'other') return true;
  const trimmedName = rawToolName?.trim() ?? '';
  if (!trimmedName || trimmedName.startsWith('mcp__') || trimmedName.startsWith('mcp:')) {
    return false;
  }
  return ACP_CODING_TOOL_TITLE_RE.test(trimmedName);
}

function isLikelyCodeOrCommandOutput(text: string): boolean {
  return (
    /^Created At:\s+\d{4}-\d{2}-\d{2}/m.test(text) ||
    /^Command exited with code \d+/m.test(text) ||
    /^Showing lines \d+-\d+ of \d+/m.test(text) ||
    /^diff --git /m.test(text) ||
    /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(text)
  );
}

function safeDecodePathSegment(raw: string): string {
  if (!raw.includes('%')) return raw;
  try {
    return decodeURIComponent(raw.replace(/%(?![\da-f]{2})/gi, '%25'));
  } catch {
    return raw;
  }
}

function parseStructuredXdtFilePath(url: string): string | null {
  if (!url.startsWith('xdt-file://')) return null;
  try {
    if (url.startsWith('xdt-file:///')) {
      const raw = url.slice('xdt-file://'.length).split(/[?#]/, 1)[0] ?? '';
      const decoded = safeDecodePathSegment(raw);
      const normalized = /^\/[A-Za-z]:[\\/]/.test(decoded) ? decoded.slice(1) : decoded;
      return normalized.startsWith('/') || /^[A-Za-z]:[\\/]/.test(normalized) ? normalized : null;
    }
    const parsed = new URL(url);
    const filePath = parsed.searchParams.get('path');
    if (!filePath) return null;
    return filePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(filePath) ? filePath : null;
  } catch {
    return null;
  }
}

export function extractInlineBase64Image(
  obj: Record<string, unknown>,
  fallbackIndex: number,
): TranscriptUserImage | null {
  const sourceObj = asRecord(obj.source);
  const rawBase64 =
    readString(obj.base64) ??
    (sourceObj?.type === 'base64' ? readString(sourceObj.data) : null);
  if (!rawBase64) return null;
  const rawMime =
    readString(obj.mimeType) ??
    (sourceObj?.type === 'base64' ? readString(sourceObj.media_type) : null) ??
    'image/png';
  const normalizedMime = rawMime.trim().toLowerCase();
  if (!SAFE_INLINE_IMAGE_MIMES.has(normalizedMime)) return null;
  const ext = INLINE_MIME_EXT[normalizedMime] ?? '.png';
  const name =
    readString(obj.originalName) ??
    readString(obj.name) ??
    `image-${fallbackIndex + 1}${ext}`;
  const size = readPositiveNumber(obj.size);
  const sha256 = readString(obj.sha256) ?? undefined;
  return {
    url: `data:${normalizedMime};base64,${rawBase64}`,
    name,
    mimeType: normalizedMime,
    ...(size !== undefined ? { size } : {}),
    ...(sha256 ? { sha256 } : {}),
  };
}

function trySerializeRecord(obj: Record<string, unknown>): string | null {
  try {
    return JSON.stringify(obj);
  } catch {
    return null;
  }
}

export function extractToolResultMedia(
  raw: unknown,
  opts?: { allowLegacyTextFiles?: boolean; toolName?: string },
): TranscriptToolMedia[] {
  const allowLegacyTextFiles = opts?.allowLegacyTextFiles !== false;
  const toolName = opts?.toolName;
  const out: TranscriptToolMedia[] = [];
  const generated: TranscriptToolMedia[] = [];
  const seenUrls = new Set<string>();
  let hasPayloadMedia = false;

  const push = (item: TranscriptToolMedia) => {
    if (seenUrls.has(item.url)) return;
    seenUrls.add(item.url);
    out.push(item);
  };

  const pushStructuredFile = (rawUrl: unknown, rawTitle?: unknown) => {
    if (typeof rawUrl !== 'string') return;
    const url = rawUrl.trim();
    if (!url || /\s/.test(url)) return;
    if (/^cindy-media:\/\/blobs\/[0-9a-f]{64}\.glb$/i.test(url)) {
      const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : basenameOf(url);
      push({ kind: 'file', url, ...(title ? { name: title } : {}) });
      return;
    }
    const filePath = parseStructuredXdtFilePath(url);
    if (!filePath) return;
    const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : basenameOf(filePath);
    push({ kind: 'file', url, ...(title ? { name: title } : {}) });
  };

  const inspectText = (text: string, allowGeneratedImage: boolean) => {
    if (!text) return;
    const payloadMedia = extractPayloadToolResultMedia(text);
    if (payloadMedia.length > 0) hasPayloadMedia = true;
    for (const entry of payloadMedia) {
      push({
        kind: entry.kind,
        url: entry.url,
        ...(entry.title ? { name: entry.title } : {}),
      });
    }
    const parsed = parseToolResultPayload(text);
    if (parsed?._xdt_render_image === false) return;
    if (allowGeneratedImage && toolName) {
      for (const entry of generatedImageStepImages(toolName, text)) {
        generated.push({ kind: entry.kind, url: entry.url });
      }
    }
    if (parsed) {
      if (Array.isArray(parsed._xdt_model_files)) {
        for (const rawFile of parsed._xdt_model_files) {
          const file = asRecord(rawFile);
          if (file) pushStructuredFile(file.url, file.name);
        }
      }
      if (Array.isArray(parsed.xdt_media_produced)) {
        for (const rawUrl of parsed.xdt_media_produced) {
          pushStructuredFile(rawUrl, undefined);
        }
      }
    }
    if (allowLegacyTextFiles && !isLikelyCodeOrCommandOutput(text)) {
      for (const file of extractPayloadToolResultFiles(text)) {
        push({
          kind: 'file',
          url: file.url,
          ...(file.title ? { name: file.title } : {}),
        });
      }
    }
  };

  const inspect = (candidate: unknown, depth: number, allowGeneratedImage: boolean) => {
    if (depth > 3 || candidate == null) return;
    if (typeof candidate === 'string') {
      inspectText(candidate, allowGeneratedImage);
      return;
    }
    if (Array.isArray(candidate)) {
      for (const item of candidate) {
        inspect(item, depth + 1, allowGeneratedImage);
      }
      return;
    }
    const obj = asRecord(candidate);
    if (!obj) return;
    if (obj._xdt_render_image === false) return;
    const isProcessMediaEnvelope = Array.isArray(obj.cindy_process_media);
    const isGhostEnvelope = obj.ok === true && asRecord(obj.result) !== null;
    const hasStructuredKey =
      isGhostEnvelope ||
      (allowGeneratedImage && Boolean(toolName) && isProcessMediaEnvelope) ||
      STRUCTURED_TOOL_MEDIA_KEYS.some((key) => key in obj);
    if (hasStructuredKey || allowLegacyTextFiles) {
      const serialized = trySerializeRecord(obj);
      if (serialized !== null) {
        inspectText(serialized, allowGeneratedImage);
      }
      if (isGhostEnvelope) {
        return;
      }
    }
    const canRecurseGenerated = allowGeneratedImage && !isProcessMediaEnvelope;
    for (const nestedKey of ['content', 'output', 'result', 'text']) {
      const nested = obj[nestedKey];
      if (nested !== undefined && nested !== candidate) {
        const nextAllowGenerated =
          canRecurseGenerated &&
          ((nestedKey === 'content' && isToolResultWrapper(obj)) ||
            (nestedKey === 'text' && obj.type === 'text'));
        inspect(nested, depth + 1, nextAllowGenerated);
      }
    }
  };

  inspect(raw, 0, true);
  if (!hasPayloadMedia) {
    for (const item of generated) {
      push(item);
    }
  }
  return out;
}

export function parseTranscriptUserImages(raw: unknown): TranscriptUserImage[] {
  if (!Array.isArray(raw)) return [];
  const out: TranscriptUserImage[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    if (!obj) continue;
    const url = readString(obj.url) ?? readString(obj.path);
    if (!url) {
      const inlineImg = extractInlineBase64Image(obj, out.length);
      if (inlineImg) out.push(inlineImg);
      continue;
    }
    const name = readString(obj.originalName) ?? readString(obj.name) ?? basenameOf(url);
    const mimeType = readString(obj.mimeType) ?? undefined;
    const size = readPositiveNumber(obj.size);
    const sha256 = readString(obj.sha256) ?? undefined;
    out.push({
      url,
      name,
      ...(mimeType ? { mimeType } : {}),
      ...(size !== undefined ? { size } : {}),
      ...(sha256 ? { sha256 } : {}),
    });
  }
  return out;
}

export function parseTranscriptUserFiles(raw: unknown): TranscriptUserFile[] {
  if (!Array.isArray(raw)) return [];
  const out: TranscriptUserFile[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    if (!obj) continue;
    const path = readString(obj.path) ?? readString(obj.url) ?? '';
    const name = readString(obj.name) ?? readString(obj.originalName) ?? (path ? basenameOf(path) : null);
    if (!name) continue;
    const size = readPositiveNumber(obj.size);
    const sha256 = readString(obj.sha256) ?? undefined;
    out.push({
      name,
      path,
      ...(size !== undefined ? { size } : {}),
      ...(sha256 ? { sha256 } : {}),
    });
  }
  return out;
}

function stripMarkdownCodeBlocks(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const proseLines: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let prevLineBlankOrStart = true;
  let inIndentedCodeBlock = false;
  for (const line of lines) {
    const openMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (!fenceChar && openMatch) {
      const token = openMatch[1]!;
      fenceChar = token[0] as '`' | '~';
      fenceLen = token.length;
      inIndentedCodeBlock = false;
      prevLineBlankOrStart = false;
      continue;
    }
    if (fenceChar) {
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
        prevLineBlankOrStart = true;
      }
      continue;
    }
    if (line.trim() === '') {
      prevLineBlankOrStart = true;
      proseLines.push(line);
      continue;
    }
    const isIndented = /^(?: {4}|\t)/.test(line);
    if (isIndented && (prevLineBlankOrStart || inIndentedCodeBlock)) {
      inIndentedCodeBlock = true;
      prevLineBlankOrStart = false;
      continue;
    }
    inIndentedCodeBlock = false;
    prevLineBlankOrStart = false;
    proseLines.push(line);
  }
  return proseLines
    .join('\n')
    .replace(/(`+)([\s\S]*?)\1/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');
}

function collectMarkdownLinkDefinitions(withoutCode: string): Map<string, string> {
  const definitions = new Map<string, string>();
  const defRe = /^\s{0,3}\[([^\]]+)\]:\s*<?([^\s>]+)>?/gm;
  let match: RegExpExecArray | null;
  while ((match = defRe.exec(withoutCode)) !== null) {
    const id = match[1]!.trim().toLowerCase();
    const dest = match[2]!.trim();
    if (id && dest && !definitions.has(id)) {
      definitions.set(id, dest);
    }
  }
  return definitions;
}

function isEscapedAt(source: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && source[i] === '\\'; i -= 1) {
    slashes += 1;
  }
  return slashes % 2 === 1;
}

export function extractRenderedMarkdownMediaUrls(markdown: string): Set<string> {
  const urls = new Set<string>();
  if (!markdown.includes('](') && !markdown.includes('][')) return urls;

  const withoutCode = stripMarkdownCodeBlocks(markdown);
  const definitions = collectMarkdownLinkDefinitions(withoutCode);

  const inlineRe = /!?\[(?:[^\]\\]|\\.)*\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = inlineRe.exec(withoutCode)) !== null) {
    const startIdx = match.index;
    const bracketIdx = withoutCode[startIdx] === '!' ? startIdx + 1 : startIdx;
    if (isEscapedAt(withoutCode, bracketIdx)) continue;
    const dest = (match[1] ?? match[2] ?? '').trim();
    if (dest) urls.add(dest);
  }

  const refRe = /!?\[((?:[^\]\\]|\\.)*)\]\[([^\]]*)\]/g;
  while ((match = refRe.exec(withoutCode)) !== null) {
    const startIdx = match.index;
    const bracketIdx = withoutCode[startIdx] === '!' ? startIdx + 1 : startIdx;
    if (isEscapedAt(withoutCode, bracketIdx)) continue;
    const id = (match[2]!.trim() || match[1]!.trim()).toLowerCase();
    const dest = definitions.get(id);
    if (dest) urls.add(dest);
  }

  return urls;
}
