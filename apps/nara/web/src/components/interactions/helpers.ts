import { answerKey } from '@cindy/maker-shared/interaction';
import type { MessageKey } from '../../i18n';
import { stripRedundantQuestionPrefix } from '../../transcriptModel';
import type { InteractionQuestion, InteractionRequest } from '../../types';

export type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string;

export interface InteractionQueueMeta {
  index: number;
  total: number;
  onSelect: (index: number) => void;
}

export type VerifiedPluginMarketSource =
  | { kind: 'local'; sourceId: string }
  | { kind: 'git'; sourceId: string; repository: string; ref?: string };

export interface PluginInstallConsentInspection {
  isPluginInstall: boolean;
  sourceUnverified: boolean;
  verifiedSource: VerifiedPluginMarketSource | null;
  sanitizedRequest: InteractionRequest;
}

const PREVIEW_MARKDOWN_BLOCK_RE = /^ {0,3}(?:```|~~~|#{1,6}\s|[-*+]\s|\d+[.)]\s|>)/;
const PREVIEW_INLINE_MARKDOWN_RE = /\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|`[^`]+`/;
const PREVIEW_ART_SCAN_MAX_LINES = 200;
const PREVIEW_ART_SCAN_MAX_LINE_CHARS = 400;

const PLUGIN_SOURCE_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const PLUGIN_SOURCE_REPO_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}){2,4}$/;
const PLUGIN_SOURCE_REF_RE = /^(?!-)[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

export function optionPreview(option: { preview?: unknown }): string | null {
  return typeof option.preview === 'string' && option.preview.trim() ? option.preview : null;
}

function isTableDelimiterRow(line: string): boolean {
  return /^[|:\- ]+$/.test(line) && line.includes('-') && line.includes('|');
}

export function isPreviewArt(preview: string): boolean {
  const lines = preview.split('\n');
  if (lines.length < 2 || lines.length > PREVIEW_ART_SCAN_MAX_LINES) return false;
  let art = false;
  for (const line of lines) {
    if (line.length > PREVIEW_ART_SCAN_MAX_LINE_CHARS) return false;
    const trimmed = line.trim();
    if (
      PREVIEW_MARKDOWN_BLOCK_RE.test(line) ||
      isTableDelimiterRow(trimmed) ||
      PREVIEW_INLINE_MARKDOWN_RE.test(line)
    ) {
      return false;
    }
    if (/[\u2500-\u257f]/.test(line) || /^[+|].*[+|]$/.test(trimmed) || /^ {2,}\S/.test(line)) art = true;
  }
  return art;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(1)} GB`;
}

export function isSafeImageDataUrl(url: string | undefined): url is string {
  return typeof url === 'string' && /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(url);
}

export function ownGet<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

export function setOwnKey<T>(prev: Record<string, T>, key: string, value: T): Record<string, T> {
  const next = Object.create(null) as Record<string, T>;
  for (const [k, v] of Object.entries(prev)) {
    next[k] = v;
  }
  next[key] = value;
  return next;
}

export function shortPlanFilePath(planFilePath: string | undefined): string | null {
  return planFilePath
    ? planFilePath.split(/[\\/]/).filter(Boolean).pop() ?? planFilePath
    : null;
}

function parseVerifiedPluginMarketSource(v: unknown): VerifiedPluginMarketSource | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const obj = v as Record<string, unknown>;
  if (typeof obj.sourceId !== 'string' || !PLUGIN_SOURCE_ID_RE.test(obj.sourceId)) return null;
  if (obj.kind === 'local') {
    return Object.keys(obj).every((k) => k === 'kind' || k === 'sourceId')
      ? { kind: 'local', sourceId: obj.sourceId }
      : null;
  }
  if (
    obj.kind === 'git' &&
    typeof obj.repository === 'string' &&
    obj.repository.length <= 256 &&
    PLUGIN_SOURCE_REPO_RE.test(obj.repository) &&
    (obj.ref === undefined || (typeof obj.ref === 'string' && PLUGIN_SOURCE_REF_RE.test(obj.ref))) &&
    Object.keys(obj).every((k) => k === 'kind' || k === 'repository' || k === 'ref' || k === 'sourceId')
  ) {
    return {
      kind: 'git',
      sourceId: obj.sourceId,
      repository: obj.repository,
      ...(typeof obj.ref === 'string' ? { ref: obj.ref } : {}),
    };
  }
  return null;
}

export function inspectPluginInstallConsent(req: InteractionRequest): PluginInstallConsentInspection {
  if (req.toolName !== 'cindy.plugin.install') {
    return {
      isPluginInstall: false,
      sourceUnverified: false,
      verifiedSource: null,
      sanitizedRequest: req,
    };
  }
  const raw =
    req.input && typeof req.input === 'object' && !Array.isArray(req.input)
      ? (req.input as Record<string, unknown>)
      : {};
  const origin =
    raw.origin === 'market' ||
    raw.origin === 'custom-market' ||
    raw.origin === 'local-file' ||
    raw.origin === 'forge'
      ? raw.origin
      : undefined;
  const operation = raw.operation === 'install' || raw.operation === 'update' ? raw.operation : undefined;
  const purpose =
    raw.purpose === 'task-capability' || raw.purpose === 'ui-capability' ? raw.purpose : undefined;
  const verifiedSource =
    origin === 'custom-market' ? parseVerifiedPluginMarketSource(raw.source) : null;
  const sourceUnverified =
    (origin === 'custom-market' && !verifiedSource) ||
    (operation === 'install' && origin === undefined && purpose === undefined);

  const safe: Record<string, string> = {};
  for (const key of ['ghost_id', 'version', 'operation', 'origin'] as const) {
    if (typeof raw[key] === 'string') safe[key] = raw[key];
  }
  return {
    isPluginInstall: true,
    sourceUnverified,
    verifiedSource,
    sanitizedRequest: { ...req, input: safe },
  };
}

export function ghostGrantLaneKey(lane: string | undefined): MessageKey {
  switch (lane) {
    case 'attachments':
      return 'thread.interaction.ghostGrantLane.attachments';
    case 'handoff':
      return 'thread.interaction.ghostGrantLane.handoff';
    case 'dir':
      return 'thread.interaction.ghostGrantLane.dir';
    case 'save_dir':
      return 'thread.interaction.ghostGrantLane.save_dir';
    case 'reveal_path':
      return 'thread.interaction.ghostGrantLane.reveal_path';
    case 'fs_write':
      return 'thread.interaction.ghostGrantLane.fs_write';
    case 'workspace':
      return 'thread.interaction.ghostGrantLane.workspace';
    case 'forge_source':
      return 'thread.interaction.ghostGrantLane.forge_source';
    case 'outside_workdir':
      return 'thread.interaction.ghostGrantLane.outside_workdir';
    default:
      return 'thread.interaction.ghostGrantLane.default';
  }
}

export function normalizeQuestionKey(q: InteractionQuestion, idx: number): string {
  const fromShared = answerKey({
    ...(q.id ? { id: q.id } : {}),
    ...(q.header ? { header: q.header } : {}),
    question: q.question ?? '',
  });
  return fromShared || `q_${idx}`;
}

export function isDistinctHeader(header: string | undefined, questionText: string): boolean {
  const h = header?.trim();
  if (!h) return false;
  const normalizedH = h.replace(/[`\s]/g, '').toLowerCase();
  const normalizedQ = questionText.replace(/[`\s]/g, '').toLowerCase();
  if (!normalizedH || normalizedH === normalizedQ) return false;
  if (normalizedQ.includes(normalizedH) && normalizedH.length > 16) return false;
  return true;
}

export function formatInteractionNotificationSummary(
  request: InteractionRequest,
  tr: TranslateFn,
): string {
  if (request.kind === 'permission') {
    const tool = request.displayName || request.toolName || 'tool';
    const head = tr('thread.interaction.permissionTitle', { tool });
    const detail = request.description?.trim();
    return detail ? `${head} — ${detail.slice(0, 120)}` : head;
  }
  if (request.kind === 'plan_review') {
    return tr('thread.interaction.planTitle');
  }
  if (request.kind === 'ask_user_question') {
    const rawQ = request.questions?.find((q) => typeof q?.question === 'string' && q.question.trim())?.question;
    const firstQ = rawQ ? stripRedundantQuestionPrefix(rawQ) : '';
    return firstQ ? firstQ.slice(0, 140) : tr('thread.interaction.questionTitle');
  }
  if (request.kind === 'ghost_grant_confirm') {
    if (request.remoteConfirmSupported === true && request.ghostName) {
      return tr(
        request.lane === 'reveal_path'
          ? 'thread.interaction.ghostGrantRevealTitle'
          : 'thread.interaction.ghostGrantTitle',
        { name: request.ghostName },
      );
    }
    return tr('thread.interaction.ghostGrantDesktopTitle');
  }
  if (request.kind === 'rename_sessions_confirm') {
    return tr('thread.interaction.renameDesktopTitle');
  }
  if (request.kind === 'issue_confirm') {
    return request.remoteConfirmSupported === true
      ? tr('thread.interaction.issueTitle')
      : tr('thread.interaction.issueDesktopTitle');
  }
  if (request.kind === 'plugin_setup') {
    const name = request.ghost?.name?.trim();
    return name
      ? tr('thread.interaction.pluginSetupTitle', { name })
      : tr('thread.interaction.pluginSetupFallbackTitle');
  }
  if (request.kind === 'input_handoff') {
    const purpose = request.purpose?.trim();
    return purpose ? purpose.slice(0, 140) : tr('thread.interaction.inputHandoffTitle');
  }
  if (request.kind === 'mcp_setup') {
    return tr('thread.interaction.mcpSetupDesktopTitle');
  }
  return tr('notifications.interactionBody');
}
