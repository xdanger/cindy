/**
 * Client-aligned attachment types, categorization, and serialization helpers for Nara.
 *
 * Wire contract mirrors:
 * - `packages/device-link/src/attachmentOssRef.ts` (`xdt-oss-attach://m/...`)
 * - `apps/mobile/src/session/attachments.ts` (`RemoteSerializedAttachment`, `RemoteImageRef`, `RemoteFileRef`)
 * - `apps/desktop/src/shared/agentInputQueue.ts` (`AgentInputSerializedFile`, `getAgentInputAttachmentBlockType`)
 * - `apps/desktop/src/main/maker-ipc/normalizeAttachments.ts` (`materializeQueuedOssAttachmentsDeferred`)
 */
import {
  OSS_ATTACHMENT_MAX_BYTES,
  buildLegacyAttachmentOssRef,
  parseAttachmentOssRef,
  parsePeerAttachmentRef,
} from '@cindy/device-link';

export type NaraAttachmentCategory = 'image' | 'pdf' | 'text' | 'office' | 'file';

export const MAX_ATTACHMENTS = 20;
export { OSS_ATTACHMENT_MAX_BYTES };

const FALLBACK_UPLOAD_MIME = 'application/octet-stream';

export interface NaraSerializedAttachment {
  id: string;
  name: string;
  path: string;
  ext: string;
  size: number;
  sha256: string;
  category: NaraAttachmentCategory;
  mimeType: string;
  url?: string;
  originalName: string;
  pathOrigin?: 'desktop-host';
}

export interface NaraPersistImageRef {
  url: string;
  originalName: string;
  mimeType?: string;
  size?: number;
  sha256?: string;
}

export interface NaraPersistFileRef {
  name: string;
  path: string;
  size?: number;
  sha256?: string;
}

export function effectiveUploadMimeType(mimeType: string | undefined): string {
  const trimmed = mimeType?.trim();
  return trimmed ? trimmed : FALLBACK_UPLOAD_MIME;
}

export function resolveUploadMimeType(name: string, fileType?: string): string {
  const trimmed = fileType?.trim().toLowerCase() ?? '';
  if (trimmed && trimmed !== FALLBACK_UPLOAD_MIME) {
    return trimmed === 'image/jpg' ? 'image/jpeg' : trimmed;
  }
  const sanitized = sanitizeAttachmentFilename(name, trimmed || undefined);
  const category = categorizeAttachment(sanitized, trimmed || undefined);
  const ext = extractFileExt(sanitized);
  return mimeTypeForAttachment(ext, category);
}

export function isWithinOssAttachmentLimit(size: number): boolean {
  return Number.isSafeInteger(size) && size > 0 && size <= OSS_ATTACHMENT_MAX_BYTES;
}

const SUPPORTED_IMAGE_EXTS = new Set(['.jpeg', '.jpg', '.png', '.gif', '.webp']);
const SUPPORTED_DOC_EXTS = new Set(['.pdf']);
const SUPPORTED_OFFICE_EXTS = new Set(['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx']);

const SUPPORTED_TEXT_EXTS = new Set([
  '.js', '.ts', '.tsx', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java',
  '.c', '.cpp', '.cc', '.cxx', '.h', '.hpp', '.hh', '.cs', '.rb', '.php',
  '.swift', '.kt', '.kts', '.scala', '.groovy', '.coffee',
  '.sol', '.lua', '.dart', '.r', '.pl', '.pm', '.ex', '.exs', '.elm',
  '.clj', '.cljs', '.cljc', '.fs', '.fsi', '.fsx', '.ml', '.mli',
  '.hs', '.erl', '.hrl', '.zig', '.nim', '.vim', '.applescript',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.psm1', '.bat', '.cmd',
  '.html', '.htm', '.xhtml', '.css', '.scss', '.sass', '.less', '.styl',
  '.vue', '.svelte', '.astro', '.svg',
  '.json', '.json5', '.jsonc', '.jsonl', '.ndjson', '.geojson',
  '.yaml', '.yml', '.xml', '.toml', '.ini', '.conf', '.cfg', '.properties',
  '.plist', '.tf', '.tfvars', '.hcl', '.gradle', '.cmake', '.mk', '.mak',
  '.lock', '.csv', '.tsv',
  '.md', '.markdown', '.mdx', '.rst', '.tex', '.bib', '.cls', '.sty',
  '.adoc', '.asciidoc', '.org', '.txt', '.text',
  '.log', '.diff', '.patch',
  '.srt', '.vtt',
  '.po', '.pot',
  '.sln', '.csproj', '.vbproj', '.fsproj', '.gemspec', '.podspec', '.cabal',
  '.vbhtml', '.vb', '.csx', '.cake', '.linq', '.props',
  '.targets', '.slnx', '.slnf', '.config', '.resx', '.settings',
  '.manifest', '.nuspec', '.runsettings', '.globalconfig', '.http', '.rest',
  '.xaml', '.axaml', '.resw', '.rdlc', '.rdl', '.pubxml',
  '.ruleset', '.dotsettings', '.testsettings', '.filters', '.gql', '.graphqls',
  '.psd1', '.ps1xml', '.psql', '.bicep', '.fbs', '.thrift',
  '.capnp', '.avsc', '.csproj.user', '.fsproj.user', '.vbproj.user',
  '.razor', '.cshtml',
  '.sql', '.graphql', '.proto', '.dockerfile',
  '.rss', '.atom',
  '.gitignore', '.gitattributes', '.gitconfig', '.gitmodules', '.gitkeep',
  '.dockerignore', '.eslintignore', '.prettierignore', '.npmignore',
  '.editorconfig', '.env', '.env.local', '.env.development', '.env.production', '.env.example',
  '.prettierrc', '.eslintrc', '.babelrc', '.npmrc', '.yarnrc',
  '.stylelintrc', '.huskyrc', '.lintstagedrc', '.browserslistrc',
  '.nvmrc', '.node-version', '.python-version', '.ruby-version', '.tool-versions',
]);

const COMPOUND_EXTS = [
  '.env.example',
  '.env.local',
  '.env.development',
  '.env.production',
  '.csproj.user',
  '.fsproj.user',
  '.vbproj.user',
];

const KNOWN_TEXT_FILENAMES = new Set([
  'dockerfile',
  'makefile',
  'gemfile',
  'rakefile',
  'procfile',
  'vagrantfile',
  'jenkinsfile',
  'cmakelists',
]);

const MIME_TO_IMAGE_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

export function sanitizeAttachmentFilename(rawName: string, mimeType?: string): string {
  const cleaned = rawName.replace(/[\\/]+$/, '');
  const slash = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  const base = (slash < 0 ? cleaned : cleaned.slice(slash + 1)).trim();
  if (base) return base;
  const normalizedMime = mimeType?.trim().toLowerCase() ?? '';
  const imgExt = MIME_TO_IMAGE_EXT[normalizedMime];
  if (imgExt) return `image${imgExt}`;
  return 'attachment';
}

export function extractFileExt(name: string): string {
  const lower = name.toLowerCase();
  for (const compound of COMPOUND_EXTS) {
    if (lower.endsWith(compound)) return compound;
  }
  const dotIdx = lower.lastIndexOf('.');
  if (dotIdx < 0) return '';
  if (dotIdx === 0) return lower;
  return lower.slice(dotIdx);
}

export function categorizeAttachment(name: string, mimeType?: string): NaraAttachmentCategory {
  const ext = extractFileExt(name);
  if (SUPPORTED_IMAGE_EXTS.has(ext)) return 'image';
  if (SUPPORTED_DOC_EXTS.has(ext)) return 'pdf';
  if (SUPPORTED_OFFICE_EXTS.has(ext)) return 'office';
  if (SUPPORTED_TEXT_EXTS.has(ext)) return 'text';
  if (!ext && KNOWN_TEXT_FILENAMES.has(name.toLowerCase())) return 'text';
  const normalizedMime = mimeType?.trim().toLowerCase() ?? '';
  if (normalizedMime in MIME_TO_IMAGE_EXT) return 'image';
  if (normalizedMime === 'application/pdf') return 'pdf';
  if (normalizedMime.startsWith('text/')) return 'text';
  return 'file';
}

export function mimeTypeForAttachment(ext: string, category: NaraAttachmentCategory): string {
  if (category === 'file') return FALLBACK_UPLOAD_MIME;
  if (category === 'pdf') return 'application/pdf';
  if (category === 'text') return 'text/plain';
  if (category === 'office') {
    const lower = ext.toLowerCase();
    if (lower === '.docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (lower === '.xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    if (lower === '.pptx') return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    if (lower === '.doc') return 'application/msword';
    if (lower === '.xls') return 'application/vnd.ms-excel';
    if (lower === '.ppt') return 'application/vnd.ms-powerpoint';
    return FALLBACK_UPLOAD_MIME;
  }
  const lower = ext.toLowerCase();
  if (lower === '.jpeg' || lower === '.jpg') return 'image/jpeg';
  if (lower === '.png') return 'image/png';
  if (lower === '.gif') return 'image/gif';
  if (lower === '.webp') return 'image/webp';
  return FALLBACK_UPLOAD_MIME;
}

/** Matches Desktop `getAgentInputAttachmentBlockType`: GIFs stay `file` on SDK blocks. */
export function getAttachmentBlockType(
  category: NaraAttachmentCategory,
  ext: string,
): 'image' | 'file' {
  return category === 'image' && ext.toLowerCase() !== '.gif' ? 'image' : 'file';
}

export function uploadExtForName(name: string, mimeType?: string): string {
  const fromName = extractFileExt(name).replace(/^\.+/, '');
  if (fromName) return fromName;
  const normalizedMime = mimeType?.trim().toLowerCase() ?? '';
  const fromMime = MIME_TO_IMAGE_EXT[normalizedMime]?.replace(/^\.+/, '');
  return fromMime || 'bin';
}

export function buildUploadedAttachment(input: {
  ossKey: string;
  name: string;
  size: number;
  sha256: string;
  mimeType?: string;
  id?: string;
}): NaraSerializedAttachment {
  if (!input.ossKey.trim()) {
    throw new Error('Attachment OSS key is required');
  }
  if (!isWithinOssAttachmentLimit(input.size)) {
    throw new Error('Attachment size is out of allowed bounds');
  }
  const name = sanitizeAttachmentFilename(input.name, input.mimeType);
  const category = categorizeAttachment(name, input.mimeType);
  const ext = extractFileExt(name);
  const mimeType = input.mimeType?.trim() || mimeTypeForAttachment(ext, category);
  // Use rollout-safe `xdt-oss-attach://` scheme so both old and new Desktop hosts parse it.
  const ref = buildLegacyAttachmentOssRef({
    ossKey: input.ossKey,
    mimeType,
    originalName: name,
    size: input.size,
    sha256: input.sha256,
  });
  const blockType = getAttachmentBlockType(category, ext);
  return {
    id: input.id ?? `nara-upload:${input.ossKey}`,
    name,
    path: ref,
    ext,
    size: input.size,
    sha256: input.sha256,
    category,
    mimeType,
    ...(category === 'image' ? { url: ref } : {}),
    ...(blockType === 'image' ? { pathOrigin: 'desktop-host' as const } : {}),
    originalName: name,
  };
}

export function buildPersistImageRefs(
  attachments: readonly NaraSerializedAttachment[],
): NaraPersistImageRef[] {
  return attachments
    .filter((item) => item.category === 'image')
    .map((item) => ({
      url: item.url || item.path,
      originalName: item.originalName || item.name,
      mimeType: item.mimeType,
      ...(item.sha256 ? { size: item.size, sha256: item.sha256 } : {}),
    }));
}

export function buildPersistFileRefs(
  attachments: readonly NaraSerializedAttachment[],
): NaraPersistFileRef[] {
  return attachments
    .filter((item) => item.category !== 'image')
    .map((item) => ({
      name: item.name,
      path: item.path,
      ...(item.sha256 ? { size: item.size, sha256: item.sha256 } : {}),
    }));
}

export function stringifyPersistedUserContent(
  text: string,
  attachments: readonly NaraSerializedAttachment[],
  slashCommandRanges?: readonly { start: number; end: number }[],
): string {
  // Distinguish an explicit empty `[]` ("confirmed no slash command", e.g. `/tmp/build.log`)
  // from `undefined` (not evaluated / ordinary non-slash text).
  const hasRanges = Array.isArray(slashCommandRanges);
  if (attachments.length === 0 && !hasRanges) return text;
  return JSON.stringify({
    text,
    images: buildPersistImageRefs(attachments),
    files: buildPersistFileRefs(attachments),
    ...(hasRanges
      ? { slashCommandRanges: slashCommandRanges.map((r) => ({ start: r.start, end: r.end })) }
      : {}),
  });
}

export function isFetchableDesktopMediaUrl(url: string): boolean {
  return (
    url.startsWith('xdt-image://') ||
    url.startsWith('cindy-media://') ||
    url.startsWith('xdt-file://') ||
    url.startsWith('xdt-video://') ||
    url.startsWith('xdt-audio://')
  );
}

/**
 * Returns the Desktop-managed media URL (`cindy-media://`, `xdt-image://`, or
 * `xdt-video://`) when an attachment is backed by Desktop's session/queue cache
 * or media store and will be cleaned up when a queued message is removed.
 */
export function getManagedDesktopAttachmentUrl(
  attachment: Pick<NaraSerializedAttachment, 'path' | 'url'>,
): string | null {
  const candidate = attachment.url || attachment.path;
  if (
    candidate.startsWith('cindy-media://') ||
    candidate.startsWith('xdt-image://') ||
    candidate.startsWith('xdt-video://')
  ) {
    return candidate;
  }
  return null;
}

export function extractAttachmentOssKey(ref: string): string | null {
  return parseAttachmentOssRef(ref)?.ossKey ?? null;
}

export function isRemoteAttachmentRefString(value: string): boolean {
  return parseAttachmentOssRef(value) !== null || parsePeerAttachmentRef(value) !== null;
}

import { formatLocalizedBytes } from './i18n/format';
import type { SupportedLocale } from './i18n/locales';

export function formatAttachmentBytes(bytes: number, locale: SupportedLocale = 'en'): string {
  return formatLocalizedBytes(bytes, locale);
}
