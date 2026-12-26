import {
  extractPayloadToolResultFiles,
  extractPayloadToolResultMedia,
  managedToolMediaKind,
  parseToolResultPayload,
} from '@cindy/maker-shared/payload-summary';
import { splitRichAnswer } from '@cindy/maker-shared/rich-answer';
import { generatedImageStepImages } from '@cindy/maker-shared/tool-process-media';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { asRecord } from '../record';
import { joinBlocksAcrossDisplayMath, normalizeMarkdownMath } from '../markdownMath';
import {
  MARKDOWN_SYNTAX_PLUGINS,
  advanceMarkdownStreamSplit,
  markdownStreamBlocks,
  type MarkdownStreamSplit,
} from '../markdownStreamBlocks';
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

const COMMAND_TOOL_NAME_RE =
  /^(?:bash|powershell|exec|exec_command|shell|local_shell|run_command|commandexecution)$/i;
const STORED_IMAGE_URL_RE = /^cindy-media:\/\/blobs\/[a-f0-9]{64}\.(?:png|jpe?g|gif|webp)$/;

export function isCommandTool(rawToolName: string | undefined, mcpToolName?: string): boolean {
  return !mcpToolName && COMMAND_TOOL_NAME_RE.test(rawToolName?.trim() ?? '');
}

export function commandStepImages(rawResult: unknown, toolUseId?: string): TranscriptToolMedia[] {
  const envelope = asRecord(rawResult);
  if (!envelope || !Array.isArray(envelope.cindy_process_media)) return [];
  const seen = new Set<string>();
  const out: TranscriptToolMedia[] = [];
  for (const value of envelope.cindy_process_media) {
    const item = asRecord(value);
    if (item?.kind !== 'image' || typeof item.url !== 'string' || !STORED_IMAGE_URL_RE.test(item.url)) {
      continue;
    }
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    out.push({ kind: 'image', url: item.url, ...(toolUseId ? { toolUseId } : {}) });
  }
  return out;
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

interface MediaMarkdownNode {
  type: string;
  url?: string;
  identifier?: string;
  children?: readonly MediaMarkdownNode[];
}

interface StreamingMediaSplitState {
  split: MarkdownStreamSplit;
  finalizedBlockCount: number;
  finalizedBlockEnd: number;
  finalizedUrls: string[];
}

const MAX_RENDERED_MEDIA_CACHE_ENTRIES = 256;
const MAX_CACHED_MARKDOWN_LENGTH = 65_536;
const MAX_PERSISTED_ASSISTANT_MEDIA_CACHE_ENTRIES = 64;
const MAX_STREAMING_SPLIT_ENTRIES = 32;
const renderedMarkdownMediaCache = new Map<string, readonly string[]>();
const persistedAssistantMediaCache = new Map<
  string,
  { text: string; urls: readonly string[] }
>();
const streamingMarkdownSplits = new Map<string, StreamingMediaSplitState>();

function isNonImageManagedMediaInsideLink(url: string): boolean {
  const kind = managedToolMediaKind(url);
  if (kind === 'video' || kind === 'audio') return true;
  if (kind === 'image') return false;
  return url.startsWith('cindy-media://') || url.startsWith('xdt-file://');
}

function buildMediaMarkdownParser() {
  return unified().use(remarkParse).use(MARKDOWN_SYNTAX_PLUGINS).freeze();
}

let cachedMediaMarkdownParser: ReturnType<typeof buildMediaMarkdownParser> | null = null;

function getMediaMarkdownParser() {
  if (!cachedMediaMarkdownParser) {
    cachedMediaMarkdownParser = buildMediaMarkdownParser();
  }
  return cachedMediaMarkdownParser;
}

function parseMarkdownMediaUrls(markdown: string, cacheResult = true): readonly string[] {
  if (
    !markdown ||
    (!markdown.includes('](') &&
      !markdown.includes('][') &&
      !markdown.includes(']:') &&
      !markdown.includes('://'))
  ) {
    return [];
  }

  const canCache = cacheResult && markdown.length <= MAX_CACHED_MARKDOWN_LENGTH;
  if (markdown.length <= MAX_CACHED_MARKDOWN_LENGTH) {
    const cached = renderedMarkdownMediaCache.get(markdown);
    if (cached !== undefined) {
      renderedMarkdownMediaCache.delete(markdown);
      renderedMarkdownMediaCache.set(markdown, cached);
      return cached;
    }
  }

  const normalized = normalizeMarkdownMath(markdown);
  const urls = new Set<string>();
  const root = getMediaMarkdownParser().parse(normalized) as MediaMarkdownNode;
  const definitions = new Map<string, string>();
  const footnoteDefinitions = new Map<string, MediaMarkdownNode>();
  const indexDefinitions = (node: MediaMarkdownNode) => {
    if (
      node.type === 'definition' &&
      typeof node.identifier === 'string' &&
      typeof node.url === 'string'
    ) {
      const id = node.identifier.toLowerCase();
      const dest = node.url.trim();
      if (id && dest && !definitions.has(id)) {
        definitions.set(id, dest);
      }
      return;
    }
    if (node.type === 'footnoteDefinition' && typeof node.identifier === 'string') {
      const id = node.identifier.toLowerCase();
      if (id && !footnoteDefinitions.has(id)) {
        footnoteDefinitions.set(id, node);
      }
    }
    if (node.children) {
      for (const child of node.children) indexDefinitions(child);
    }
  };
  indexDefinitions(root);

  const visitedFootnotes = new Set<string>();
  const collectUrls = (node: MediaMarkdownNode, insideLink: boolean) => {
    if (node.type === 'footnoteDefinition') return;
    if (node.type === 'footnoteReference') {
      const id = typeof node.identifier === 'string' ? node.identifier.toLowerCase() : '';
      if (id && !visitedFootnotes.has(id)) {
        visitedFootnotes.add(id);
        const def = footnoteDefinitions.get(id);
        if (def?.children) {
          for (const child of def.children) collectUrls(child, false);
        }
      }
      return;
    }
    if (node.type === 'table') {
      const rows = node.children ?? [];
      const columnCount = rows[0]?.children?.length ?? 0;
      for (const row of rows) {
        const cells = row.children ?? [];
        const limit = Math.min(cells.length, columnCount);
        for (let i = 0; i < limit; i += 1) {
          collectUrls(cells[i]!, insideLink);
        }
      }
      return;
    }
    if (node.type === 'image') {
      const dest = typeof node.url === 'string' ? node.url.trim() : '';
      if (dest && (!insideLink || !isNonImageManagedMediaInsideLink(dest))) {
        urls.add(dest);
      }
    } else if (node.type === 'link') {
      const dest = typeof node.url === 'string' ? node.url.trim() : '';
      if (dest) urls.add(dest);
    } else if (node.type === 'imageReference') {
      const id = typeof node.identifier === 'string' ? node.identifier.toLowerCase() : '';
      const dest = id ? definitions.get(id) : undefined;
      if (dest && (!insideLink || !isNonImageManagedMediaInsideLink(dest))) {
        urls.add(dest);
      }
    } else if (node.type === 'linkReference') {
      const id = typeof node.identifier === 'string' ? node.identifier.toLowerCase() : '';
      const dest = id ? definitions.get(id) : undefined;
      if (dest) urls.add(dest);
    }
    const nextInsideLink = insideLink || node.type === 'link' || node.type === 'linkReference';
    if (node.children) {
      for (const child of node.children) collectUrls(child, nextInsideLink);
    }
  };
  collectUrls(root, false);

  const result = [...urls];
  if (canCache) {
    if (renderedMarkdownMediaCache.size >= MAX_RENDERED_MEDIA_CACHE_ENTRIES) {
      const oldestKey = renderedMarkdownMediaCache.keys().next().value;
      if (oldestKey !== undefined) {
        renderedMarkdownMediaCache.delete(oldestKey);
      }
    }
    renderedMarkdownMediaCache.set(markdown, result);
  }
  return result;
}

function storeStreamingSplitState(splitKey: string, state: StreamingMediaSplitState): void {
  if (streamingMarkdownSplits.has(splitKey)) {
    streamingMarkdownSplits.delete(splitKey);
  } else if (streamingMarkdownSplits.size >= MAX_STREAMING_SPLIT_ENTRIES) {
    const oldestKey = streamingMarkdownSplits.keys().next().value;
    if (oldestKey !== undefined) {
      streamingMarkdownSplits.delete(oldestKey);
    }
  }
  streamingMarkdownSplits.set(splitKey, state);
}

function parseStreamingMarkdownMediaUrls(markdown: string, splitKey: string): readonly string[] {
  const previous = streamingMarkdownSplits.get(splitKey) ?? null;
  const split = advanceMarkdownStreamSplit(previous?.split ?? null, markdown);
  if (split.whole) {
    storeStreamingSplitState(splitKey, {
      split,
      finalizedBlockCount: 0,
      finalizedBlockEnd: 0,
      finalizedUrls: [],
    });
    return parseMarkdownMediaUrls(markdown, false);
  }
  const blocks = joinBlocksAcrossDisplayMath(markdownStreamBlocks(split));
  if (blocks.length <= 1) {
    storeStreamingSplitState(splitKey, {
      split,
      finalizedBlockCount: 0,
      finalizedBlockEnd: 0,
      finalizedUrls: [],
    });
    return parseMarkdownMediaUrls(markdown, false);
  }
  const finalizedTarget = blocks.length - 1;
  const canReusePrevious = Boolean(
    previous &&
      !previous.split.whole &&
      markdown.startsWith(previous.split.source) &&
      previous.finalizedBlockCount <= finalizedTarget &&
      (previous.finalizedBlockCount === 0 ||
        blocks[previous.finalizedBlockCount - 1]!.start +
          blocks[previous.finalizedBlockCount - 1]!.text.length ===
          previous.finalizedBlockEnd),
  );
  const finalizedSet = new Set<string>(canReusePrevious ? previous!.finalizedUrls : []);
  const startIndex = canReusePrevious ? previous!.finalizedBlockCount : 0;
  for (let index = startIndex; index < finalizedTarget; index += 1) {
    for (const url of parseMarkdownMediaUrls(blocks[index]!.text, false)) {
      finalizedSet.add(url);
    }
  }
  const finalizedUrls = [...finalizedSet];
  const lastFinalized = blocks[finalizedTarget - 1]!;
  storeStreamingSplitState(splitKey, {
    split,
    finalizedBlockCount: finalizedTarget,
    finalizedBlockEnd: lastFinalized.start + lastFinalized.text.length,
    finalizedUrls,
  });
  const tailUrls = parseMarkdownMediaUrls(blocks[blocks.length - 1]!.text, false);
  if (tailUrls.length === 0) return finalizedUrls;
  const merged = new Set<string>(finalizedUrls);
  for (const url of tailUrls) merged.add(url);
  return [...merged];
}

export function extractRenderedMarkdownMediaUrls(markdown: string): Set<string> {
  return new Set(parseMarkdownMediaUrls(markdown));
}

export function extractAssistantRenderedMediaUrls(
  markdown: string,
  options?: { streamKey?: string; streaming?: boolean },
): Set<string> {
  if (!markdown) return new Set();
  const streaming = Boolean(options?.streaming);
  const streamKey = options?.streamKey;
  if (!streaming && streamKey) {
    streamingMarkdownSplits.delete(streamKey);
    const cached = persistedAssistantMediaCache.get(streamKey);
    if (cached && cached.text === markdown) {
      persistedAssistantMediaCache.delete(streamKey);
      persistedAssistantMediaCache.set(streamKey, cached);
      return new Set(cached.urls);
    }
  }
  const cachePersisted = (urls: readonly string[]) => {
    if (!streaming && streamKey) {
      if (persistedAssistantMediaCache.has(streamKey)) {
        persistedAssistantMediaCache.delete(streamKey);
      } else if (
        persistedAssistantMediaCache.size >= MAX_PERSISTED_ASSISTANT_MEDIA_CACHE_ENTRIES
      ) {
        const oldestKey = persistedAssistantMediaCache.keys().next().value;
        if (oldestKey !== undefined) {
          persistedAssistantMediaCache.delete(oldestKey);
        }
      }
      persistedAssistantMediaCache.set(streamKey, { text: markdown, urls });
    }
    return new Set(urls);
  };
  if (/cindy-(?:ui|draft)/i.test(markdown)) {
    const parts = splitRichAnswer(markdown);
    if (parts.some((part) => part.kind !== 'markdown')) {
      const urls = new Set<string>();
      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index]!;
        if (part.kind === 'rich' || !part.source.trim()) continue;
        const isTrailingPart = index === parts.length - 1;
        const partUrls =
          streaming && isTrailingPart && streamKey
            ? parseStreamingMarkdownMediaUrls(part.source, `${streamKey}:${part.key}`)
            : parseMarkdownMediaUrls(part.source, !streaming || !isTrailingPart);
        for (const url of partUrls) {
          urls.add(url);
        }
      }
      return cachePersisted([...urls]);
    }
  }
  if (streaming && streamKey) {
    return new Set(parseStreamingMarkdownMediaUrls(markdown, streamKey));
  }
  return cachePersisted(parseMarkdownMediaUrls(markdown, !streaming));
}
