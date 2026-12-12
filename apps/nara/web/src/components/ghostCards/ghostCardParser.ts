import type { PrStatusKind, PrStatusResult } from '@cindy/maker-shared';
import {
  normalizeGhostCardPendingLabel,
  parseGhostCardPendingView,
  type GhostCardPendingView,
} from '@cindy/maker-shared/ghost-card-action';
import {
  parseGhostCardForm,
  parseMailCard,
  type GhostCardFormField,
  type MailCardData,
} from '@cindy/maker-shared/ghost-card-form';

const STATUSES = ['running', 'queued', 'success', 'failure', 'waiting', 'cancelled', 'skipped'] as const;
export type StructuredStatus = (typeof STATUSES)[number];

const ICON_NAMES = [
  'settings',
  'copy',
  'rotate-ccw',
  'refresh-cw',
  'bell',
  'file-text',
  'external-link',
] as const;
export type StructuredIcon = (typeof ICON_NAMES)[number];

const PR_STATES: readonly PrStatusKind[] = ['open', 'draft', 'merged', 'closed'];
const MAX_TEXT = 500;
const MAX_BLOCKS = 80;
const MAX_SEGMENTS = 60;
const MAX_PROGRESS_LINES = 4;

export interface StructuredRow {
  status?: StructuredStatus;
  lines: string[];
  end?: string;
  level: 1 | 2;
  action?: string;
  open?: boolean;
}

export type StructuredBlock = { row: StructuredRow } | { text: string } | { action: string };

export interface StructuredParts {
  status?: StructuredStatus;
  progress?: { segments: StructuredStatus[]; lines: string[]; end?: string };
  callout?: string[];
  details?: StructuredBlock[];
}

export interface StructuredAction {
  id: string;
  label: string;
  url?: string;
  prompt?: string;
  disabled: boolean;
  submit?: boolean;
  primary?: boolean;
  danger?: boolean;
  selected?: boolean;
  copy?: string;
  prState?: PrStatusKind;
  toggle?: { on: boolean; title: string; hint?: string };
  displayParts?: string[];
  clearAction?: { id: string; label: string; selected: boolean };
  icon?: StructuredIcon;
  iconOnly?: boolean;
  disclosure?: 'open' | 'closed';
  zone?: 'details';
  modelSelect?: boolean;
  pendingLabel?: string;
}

export interface PrSettingsMeta {
  title?: string;
  lines: string[];
}

export interface PrStatusSlot {
  key: string;
  fallback: string[];
  status?: Extract<PrStatusResult, { ok: true }>;
}

export interface TaskArchiveMeta {
  auto: boolean;
}

export interface ParsedGhostCardActions {
  pluginId: string;
  revision: string;
  items: StructuredAction[];
  form: GhostCardFormField[] | null;
  changeAction?: string;
  mail: MailCardData | null;
  legacyMail: boolean;
  mailUpload: boolean;
  live?: string;
  prSettings?: PrSettingsMeta;
  prStatus: PrStatusSlot[];
  taskArchive?: TaskArchiveMeta;
  structured?: StructuredParts;
  pending?: GhostCardPendingView | null;
  supersededBy?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStatus(value: unknown): value is StructuredStatus {
  return typeof value === 'string' && (STATUSES as readonly string[]).includes(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TEXT;
}

function isTextList(value: unknown, max: number): value is string[] {
  return Array.isArray(value) && value.length <= max && value.every(isText);
}

function isActionId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_:-]{1,128}$/.test(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function ghostCardPlainText(markdown: string): string {
  return markdown.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, '$1').trim();
}

export function linkHost(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return ['http:', 'https:'].includes(parsed.protocol)
      ? parsed.host.replace(/^www\./, '')
      : undefined;
  } catch {
    return undefined;
  }
}

export function findCardTitleLink<A extends StructuredAction>(
  actions: readonly A[],
  title: string | undefined,
): { action: A; host: string } | undefined {
  if (!title) return undefined;
  for (const action of actions) {
    if (!action.url || action.disabled || (action.displayParts?.[0] ?? action.label) !== title) {
      continue;
    }
    const host = linkHost(action.url);
    if (host) return { action, host };
  }
  return undefined;
}

export function parseStructuredActionHints(
  item: Record<string, unknown>,
): Pick<StructuredAction, 'icon' | 'iconOnly' | 'disclosure' | 'zone' | 'modelSelect'> {
  const icon =
    typeof item.icon === 'string' && (ICON_NAMES as readonly string[]).includes(item.icon)
      ? (item.icon as StructuredIcon)
      : undefined;
  return {
    ...(icon ? { icon } : {}),
    ...(icon && item.iconOnly === true ? { iconOnly: true } : {}),
    ...(item.disclosure === 'open' || item.disclosure === 'closed'
      ? { disclosure: item.disclosure }
      : {}),
    ...(item.zone === 'details' ? { zone: 'details' as const } : {}),
    ...(item.modelSelect === true ? { modelSelect: true } : {}),
  };
}

function parseRow(value: unknown): StructuredRow | undefined {
  if (!isRecord(value)) return undefined;
  const { status, lines, end, level, action, open } = value;
  if (
    !isTextList(lines, 4) ||
    !lines.length ||
    (level !== 1 && level !== 2) ||
    (status !== undefined && !isStatus(status)) ||
    (end !== undefined && !isText(end)) ||
    (action !== undefined && !isActionId(action)) ||
    (open !== undefined && typeof open !== 'boolean')
  ) {
    return undefined;
  }
  return {
    ...(status !== undefined ? { status } : {}),
    lines,
    ...(end !== undefined ? { end } : {}),
    level,
    ...(action !== undefined ? { action } : {}),
    ...(open !== undefined ? { open } : {}),
  };
}

export function parseStructuredParts(value: unknown): StructuredParts | undefined {
  if (!isRecord(value)) return undefined;
  const { status, progress, callout, details } = value;
  const parts: StructuredParts = {};
  if (status !== undefined) {
    if (!isStatus(status)) return undefined;
    parts.status = status;
  }
  if (progress !== undefined) {
    if (!isRecord(progress)) return undefined;
    const { segments, lines, end } = progress;
    if (
      !Array.isArray(segments) ||
      !segments.length ||
      segments.length > MAX_SEGMENTS ||
      !segments.every(isStatus) ||
      !isTextList(lines, MAX_PROGRESS_LINES) ||
      (end !== undefined && !isText(end))
    ) {
      return undefined;
    }
    parts.progress = { segments, lines, ...(end !== undefined ? { end } : {}) };
  }
  if (callout !== undefined) {
    if (!isTextList(callout, 6) || !callout.length) return undefined;
    parts.callout = callout;
  }
  if (details !== undefined) {
    if (!Array.isArray(details) || !details.length || details.length > MAX_BLOCKS) return undefined;
    const blocks: StructuredBlock[] = [];
    for (const block of details) {
      if (!isRecord(block) || ['row', 'text', 'action'].filter((key) => key in block).length !== 1) {
        return undefined;
      }
      if ('row' in block) {
        const row = parseRow(block.row);
        if (!row) return undefined;
        blocks.push({ row });
      } else if (isText(block.text)) {
        blocks.push({ text: block.text });
      } else if (isActionId(block.action)) {
        blocks.push({ action: block.action });
      } else {
        return undefined;
      }
    }
    parts.details = blocks;
  }
  return Object.keys(parts).length ? parts : undefined;
}

function parsePrStatus(value: unknown): PrStatusSlot['status'] {
  if (!isRecord(value)) return undefined;
  if (value.ok !== true || !PR_STATES.includes(value.status as PrStatusKind)) return undefined;
  const checks = isRecord(value.checks) ? value.checks : null;
  const validChecks =
    checks !== null &&
    ['total', 'failed', 'passed', 'pending', 'skipped'].every((key) => isCount(checks[key]));
  const text = (v: unknown) => (typeof v === 'string' ? v : null);
  return {
    ok: true,
    owner: typeof value.owner === 'string' ? value.owner : '',
    repo: typeof value.repo === 'string' ? value.repo : '',
    prNumber: typeof value.prNumber === 'number' ? value.prNumber : 0,
    title: typeof value.title === 'string' ? value.title : '',
    htmlUrl: typeof value.htmlUrl === 'string' ? value.htmlUrl : '',
    branch: typeof value.branch === 'string' ? value.branch : '',
    status: value.status as PrStatusKind,
    unresolvedCount: isCount(value.unresolvedCount) ? value.unresolvedCount : null,
    checks: validChecks
      ? (checks as unknown as NonNullable<Extract<PrStatusResult, { ok: true }>['checks']>)
      : null,
    ...('mergeState' in value ? { mergeState: text(value.mergeState) } : {}),
    ...('reviewDecision' in value ? { reviewDecision: text(value.reviewDecision) } : {}),
  };
}

function parsePrStatusSlots(value: unknown): PrStatusSlot[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 4).flatMap((slot) => {
    if (!isRecord(slot) || typeof slot.key !== 'string' || !Array.isArray(slot.fallback)) return [];
    const fallback = slot.fallback
      .filter((entry): entry is string => typeof entry === 'string' && entry.length <= 200)
      .slice(0, 8);
    const status = parsePrStatus(slot.status);
    return [{ key: slot.key, fallback, ...(status ? { status } : {}) }];
  });
}

function parsePrSettingsMeta(value: unknown): PrSettingsMeta | undefined {
  if (!isRecord(value)) return undefined;
  const title =
    typeof value.title === 'string' && value.title.trim() && value.title.length <= 64
      ? value.title.trim()
      : undefined;
  const lines = Array.isArray(value.lines)
    ? value.lines
        .filter((line): line is string => typeof line === 'string' && line.length > 0 && line.length <= 240)
        .slice(0, 24)
    : [];
  return title || lines.length ? { ...(title ? { title } : {}), lines } : undefined;
}

export function parseGhostCardActionsData(value: unknown): ParsedGhostCardActions | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.pluginId !== 'string' ||
    typeof value.revision !== 'string' ||
    !Array.isArray(value.items) ||
    value.items.length > 64
  ) {
    return null;
  }

  const items: StructuredAction[] = [];
  for (const raw of value.items) {
    if (!isRecord(raw)) continue;
    if (
      typeof raw.id !== 'string' ||
      typeof raw.label !== 'string' ||
      raw.label.length > 2048 ||
      typeof raw.disabled !== 'boolean'
    ) {
      continue;
    }
    if (raw.prompt !== undefined && typeof raw.prompt !== 'string') continue;
    if (raw.submit !== undefined && typeof raw.submit !== 'boolean') continue;
    if (raw.url !== undefined && typeof raw.url !== 'string') continue;
    if (raw.primary !== undefined && typeof raw.primary !== 'boolean') continue;
    if (raw.danger !== undefined && typeof raw.danger !== 'boolean') continue;
    if (raw.selected !== undefined && typeof raw.selected !== 'boolean') continue;
    if (raw.copy !== undefined && typeof raw.copy !== 'string') continue;
    if (raw.prState !== undefined && !PR_STATES.includes(raw.prState as PrStatusKind)) continue;
    if (raw.toggle !== undefined) {
      if (
        !isRecord(raw.toggle) ||
        typeof raw.toggle.on !== 'boolean' ||
        typeof raw.toggle.title !== 'string' ||
        raw.toggle.title.length > 200 ||
        (raw.toggle.hint !== undefined &&
          (typeof raw.toggle.hint !== 'string' || raw.toggle.hint.length > 400))
      ) {
        continue;
      }
    }
    const rawParts = raw.displayParts;
    const displayParts = Array.isArray(rawParts)
      ? rawParts
          .filter((part): part is string => typeof part === 'string' && part.length > 0 && part.length <= 200)
          .slice(0, 4)
      : undefined;
    const rawClear = isRecord(raw.clearAction) ? raw.clearAction : undefined;
    const clearAction =
      rawClear &&
      typeof rawClear.id === 'string' &&
      rawClear.id.length > 0 &&
      rawClear.id.length <= 128 &&
      typeof rawClear.label === 'string' &&
      rawClear.label.length > 0 &&
      rawClear.label.length <= 64 &&
      typeof rawClear.selected === 'boolean'
        ? { id: rawClear.id, label: rawClear.label, selected: rawClear.selected }
        : undefined;
    const pendingLabel = normalizeGhostCardPendingLabel(raw.pendingLabel);
    const hints = parseStructuredActionHints(raw);
    items.push({
      id: raw.id,
      label: raw.label,
      disabled: raw.disabled,
      ...(typeof raw.url === 'string' ? { url: raw.url } : {}),
      ...(typeof raw.prompt === 'string' ? { prompt: raw.prompt } : {}),
      ...(raw.submit === true ? { submit: true } : {}),
      ...(raw.primary === true ? { primary: true } : {}),
      ...(raw.danger === true ? { danger: true } : {}),
      ...(typeof raw.selected === 'boolean' ? { selected: raw.selected } : {}),
      ...(typeof raw.copy === 'string' ? { copy: raw.copy } : {}),
      ...(typeof raw.prState === 'string' ? { prState: raw.prState as PrStatusKind } : {}),
      ...(isRecord(raw.toggle)
        ? {
            toggle: {
              on: raw.toggle.on as boolean,
              title: raw.toggle.title as string,
              ...(typeof raw.toggle.hint === 'string' ? { hint: raw.toggle.hint } : {}),
            },
          }
        : {}),
      ...(displayParts?.length ? { displayParts } : {}),
      ...(clearAction ? { clearAction } : {}),
      ...(pendingLabel ? { pendingLabel } : {}),
      ...hints,
    });
  }

  const prSettings = parsePrSettingsMeta(value.prSettings);
  const structured = parseStructuredParts(value.structured);
  const taskArchive =
    isRecord(value.taskArchive) && typeof value.taskArchive.auto === 'boolean'
      ? { auto: value.taskArchive.auto }
      : undefined;

  return {
    pluginId: value.pluginId,
    revision: value.revision,
    items,
    form: parseGhostCardForm(value.form),
    ...(typeof value.changeAction === 'string' ? { changeAction: value.changeAction } : {}),
    mail: parseMailCard(value.mail),
    legacyMail: value.legacyMail === true,
    mailUpload: value.mailUpload === true,
    ...(typeof value.live === 'string' && value.live.length > 0 && value.live.length <= 64
      ? { live: value.live }
      : {}),
    ...(prSettings ? { prSettings } : {}),
    prStatus: parsePrStatusSlots(value.prStatus),
    ...(taskArchive ? { taskArchive } : {}),
    ...(structured ? { structured } : {}),
    pending: parseGhostCardPendingView(value),
    ...(typeof value.supersededBy === 'string' && value.supersededBy.length > 0
      ? { supersededBy: value.supersededBy }
      : {}),
  };
}
