/**
 * Transcript normalization, tool-result pairing, and Amp-style activity grouping.
 *
 * Handles all Cindy agent wire shapes:
 * - Separate SQLite rows (`role: 'thinking' | 'tool_use' | 'tool_result' | 'user' | 'assistant' | 'error'`)
 * - Content-block arrays (`[{ type: 'thinking' | 'tool_use' | 'tool_result' | 'text', ... }]`)
 * - All engines: Claude Code (`Bash/Read/Grep/...`), Codex (`exec/file_change/web_search`),
 *   Pi (`bash/read/edit/write/grep/find/ls`), and ACP (`toolName` display title + `acpKind`).
 */
import type { MessageAutomationOriginInfo, RawMessage } from './types';
import { extractMessageAutomationOrigin } from './schedules';
import {
  capitalizeFirstLocalized,
  selectPluralCategory,
  translate,
  type MessageKey,
  type SupportedLocale,
} from './i18n';
import { parseMessageTimestamp } from './messageOrder';
import { projectSlashCommandsInText } from '@cindy/maker-shared/composer-palette';
import {
  classifyAskUserCard,
  normalizeAskQuestionResponder,
  normalizeAskQuestions,
  normalizeAskSkippedKeys,
  type AskUserCardClassification,
} from '@cindy/maker-shared/interaction';
import {
  extractPlanTodos,
  findMessageTodoInsertions,
  getLatestMessageTodoState,
  isAgentPlanToolName,
  isPlanUserBoundary,
  isSubagentParentToolUseId,
  type MessageRenderSourceMessageLike,
  type MessageRenderTodoItem,
  type MessageRenderTodoSource,
} from '@cindy/maker-shared/message-render';

export type AgentPlanTodoItem = MessageRenderTodoItem;
export type AgentPlanSource = MessageRenderTodoSource;

export type TranscriptPlanReviewStatus = 'pending' | 'approved' | 'revised' | 'cancelled' | 'expired';

/**
 * Strips the generic ACP elicitation boilerplate prefix ("The agent has a question.")
 * when followed by actual question text.
 */
export function stripRedundantQuestionPrefix(text: string): string {
  const trimmed = text.trim();
  const stripped = trimmed.replace(/^the agent has a question\.?\s*/i, '').trim();
  return stripped || trimmed;
}

/** Number of recent activity rows visible in the rolling live preview while running. */
export const MAX_LIVE_ACTIVITY_STEPS = 5;

export type ActivityCategory = 'command' | 'search' | 'read' | 'edit' | 'thinking' | 'other';

export type ActivityVerbKey =
  | 'ran'
  | 'search'
  | 'grep'
  | 'glob'
  | 'read'
  | 'fetched'
  | 'listed'
  | 'edited'
  | 'wrote'
  | 'thinking'
  | 'thought'
  | 'tool'
  | 'result'
  | 'error';

const VERB_MESSAGE_KEYS: Readonly<Record<ActivityVerbKey, MessageKey>> = {
  ran: 'thread.activity.verb.ran',
  search: 'thread.activity.verb.search',
  grep: 'thread.activity.verb.grep',
  glob: 'thread.activity.verb.glob',
  read: 'thread.activity.verb.read',
  fetched: 'thread.activity.verb.fetched',
  listed: 'thread.activity.verb.listed',
  edited: 'thread.activity.verb.edited',
  wrote: 'thread.activity.verb.wrote',
  thinking: 'thread.activity.verb.thinking',
  thought: 'thread.activity.verb.thought',
  tool: 'thread.activity.verb.tool',
  result: 'thread.activity.verb.result',
  error: 'thread.activity.verb.error',
};

export interface ActivityStep {
  id: string;
  category: ActivityCategory;
  verb: string;
  verbKey?: ActivityVerbKey;
  target: string;
  monoTarget: boolean;
  toolUseId?: string;
  inputText?: string;
  outputText?: string;
  isError?: boolean;
  running?: boolean;
  settled?: boolean;
}

export function formatActivityVerb(
  step: Pick<ActivityStep, 'verb' | 'verbKey'>,
  locale: SupportedLocale = 'en',
): string {
  if (step.verbKey) {
    return translate(locale, VERB_MESSAGE_KEYS[step.verbKey]);
  }
  return step.verb;
}

export interface TranscriptUserImage {
  url: string;
  name: string;
  mimeType?: string;
  size?: number;
  sha256?: string;
}

export interface TranscriptUserFile {
  name: string;
  path: string;
  size?: number;
  sha256?: string;
}

export type TranscriptItem =
  | {
      kind: 'user';
      key: string;
      text: string;
      images?: TranscriptUserImage[];
      files?: TranscriptUserFile[];
      automationOrigin?: MessageAutomationOriginInfo;
    }
  | { kind: 'assistant'; key: string; text: string }
  | { kind: 'error'; key: string; text: string }
  | {
      kind: 'ask_user';
      key: string;
      requestId?: string;
      classification: AskUserCardClassification;
    }
  | {
      kind: 'plan_review';
      key: string;
      requestId?: string;
      status: TranscriptPlanReviewStatus;
      plan: string;
      planFilePath?: string;
      feedback?: string;
    }
  | {
      kind: 'agent_plan';
      key: string;
      todos: AgentPlanTodoItem[];
      source: AgentPlanSource;
      running: boolean;
    }
  | {
      kind: 'activity';
      key: string;
      steps: ActivityStep[];
      running: boolean;
      startedAtMs?: number;
      durationMs?: number;
    };

export interface LiveStreamingTool {
  name: string;
  input?: unknown;
  acpKind?: string;
  detail?: string;
  toolUseId?: string;
  persistId?: string | null;
  agentMeta?: Record<string, unknown> | null;
  outputText?: string;
  isError?: boolean;
  settled?: boolean;
}

export type LiveStreamingEntry =
  | { kind: 'thinking'; key: string; text: string; blockId?: string | null; atMs?: number }
  | { kind: 'tool_use'; key: string; tool: LiveStreamingTool; atMs?: number; updatedLive?: boolean }
  | {
      kind: 'text';
      key: string;
      text: string;
      persistId?: string | null;
      atMs?: number;
      reconciled?: boolean;
    };

export interface LiveStreamingInput {
  text: string;
  thinking: string;
  tools: LiveStreamingTool[];
  timeline?: readonly LiveStreamingEntry[];
  startedAtMs?: number | null;
  textStartedAtMs?: number | null;
  thinkingAtTail?: boolean;
}

export interface ActivityGroupView {
  canToggle: boolean;
  effectiveExpanded: boolean;
  isLivePreview: boolean;
  visibleSteps: readonly ActivityStep[];
  hiddenCount: number;
}

/**
 * Resolves what an activity group displays in both running and completed states:
 * - Running + collapsed: rolling live preview of the latest `maxLiveSteps` steps (never hides live progress).
 * - Running + expanded: all steps (only toggleable when total steps exceed `maxLiveSteps`).
 * - Completed + collapsed: empty list (header summary only).
 * - Completed + expanded: all steps.
 */
export function resolveActivityGroupView(opts: {
  steps: readonly ActivityStep[];
  running: boolean;
  expanded: boolean;
  maxLiveSteps?: number;
}): ActivityGroupView {
  const maxLive = Math.max(1, opts.maxLiveSteps ?? MAX_LIVE_ACTIVITY_STEPS);
  const canToggle = !opts.running || opts.steps.length > maxLive;
  const effectiveExpanded = opts.expanded && canToggle;
  const isLivePreview = opts.running && !effectiveExpanded;
  const visibleSteps = effectiveExpanded
    ? opts.steps
    : isLivePreview
      ? opts.steps.slice(-maxLive)
      : [];
  const hiddenCount = Math.max(0, opts.steps.length - visibleSteps.length);
  return { canToggle, effectiveExpanded, isLivePreview, visibleSteps, hiddenCount };
}

/**
 * Formats an elapsed activity duration in the active UI locale:
 * e.g. `1s`, `42s`, `2m 6s`, `1h 5m` (en) or `42 秒`, `2 分 6 秒`, `1 小时 5 分` (zh-CN).
 */
export function formatActivityDuration(ms: number, locale: SupportedLocale = 'en'): string {
  const totalSec = Math.max(1, Math.round((Number.isFinite(ms) ? ms : 0) / 1000));
  if (totalSec < 60) {
    return translate(locale, 'thread.activity.duration.seconds', { seconds: totalSec });
  }
  if (totalSec >= 3_600) {
    const days = Math.floor(totalSec / 86_400);
    const hours = Math.floor((totalSec % 86_400) / 3_600);
    const minutes = Math.floor((totalSec % 3_600) / 60);
    return days > 0
      ? translate(locale, 'thread.activity.duration.daysHoursMinutes', { days, hours, minutes })
      : translate(locale, 'thread.activity.duration.hoursMinutes', { hours, minutes });
  }
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return seconds === 0
    ? translate(locale, 'thread.activity.duration.minutes', { minutes })
    : translate(locale, 'thread.activity.duration.minutesSeconds', { minutes, seconds });
}

function parseContent(raw: unknown): unknown {
  if (raw == null) return '';
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return raw;
      }
    }
    return raw;
  }
  return raw;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function collapseSingleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function basenameOf(filePath: string): string {
  const cleaned = filePath.replace(/[\\/]+$/, '');
  if (!cleaned) return filePath;
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

function formatJsonOrText(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'object' && !Array.isArray(value) && Object.keys(value as object).length === 0) {
    return undefined;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function looksLikeShellCommand(text: string): boolean {
  if (!text) return false;
  return (
    /&&|\|\||\||\n/.test(text) ||
    /^(git|rg|fd|eza|ls|cat|head|tail|grep|find|sed|awk|python3?|node|pnpm|npm|yarn|bun|npx|curl|wget|cd|mkdir|cp|mv|rm|trash|docker|kubectl|wrangler|cargo|go|make|sh|bash|zsh|for\s+\w+\s+in)\b/.test(
      text.trim(),
    )
  );
}

function extractToolOutputText(raw: unknown): { text: string; isError: boolean } {
  const parsed = parseContent(raw);
  if (typeof parsed === 'string') {
    const isError =
      /Command exited with code [1-9]\d*/.test(parsed) ||
      /^Error:/m.test(parsed);
    return { text: parsed.trim(), isError };
  }
  if (Array.isArray(parsed)) {
    const parts: string[] = [];
    let isError = false;
    for (const item of parsed) {
      if (typeof item === 'string') {
        if (item.trim()) parts.push(item.trim());
        continue;
      }
      const obj = asRecord(item);
      if (!obj) continue;
      if (obj.isError === true || obj.is_error === true) isError = true;
      const text = readString(obj.text) ?? readString(obj.content) ?? readString(obj.output);
      if (text) parts.push(text);
    }
    const joined = parts.join('\n');
    return {
      text: joined || formatJsonOrText(parsed) || '',
      isError: isError || /Command exited with code [1-9]\d*/.test(joined),
    };
  }
  const obj = asRecord(parsed);
  if (obj) {
    const isError = obj.isError === true || obj.is_error === true || Boolean(obj.error);
    const candidate = obj.output ?? obj.result ?? obj.content ?? obj.text ?? obj.stdout ?? obj.stderr;
    if (typeof candidate === 'string') {
      return {
        text: candidate.trim(),
        isError: isError || /Command exited with code [1-9]\d*/.test(candidate),
      };
    }
    if (candidate !== undefined) {
      return { text: formatJsonOrText(candidate) ?? '', isError };
    }
    return { text: formatJsonOrText(obj) ?? '', isError };
  }
  return { text: String(parsed ?? ''), isError: false };
}

function humanizeMcpName(rawName: string): { verb: string; prefix?: string } | null {
  if (rawName.startsWith('mcp__')) {
    const segs = rawName.slice(5).split('__').filter(Boolean);
    if (segs.length >= 2) {
      return { verb: segs[0]!, prefix: segs.slice(1).join(' ').replace(/_/g, ' ') };
    }
  }
  if (rawName.startsWith('mcp:')) {
    const segs = rawName.split(':').filter(Boolean);
    if (segs.length >= 3) {
      return { verb: segs[1]!, prefix: segs.slice(2).join(' ').replace(/_/g, ' ') };
    }
  }
  return null;
}

export function describeToolCall(opts: {
  id: string;
  toolName: string;
  input: unknown;
  acpKind?: string;
  toolUseId?: string;
  running?: boolean;
}): ActivityStep {
  const rawName = opts.toolName.trim() || 'Tool';
  const lower = rawName.toLowerCase();
  const inp = asRecord(opts.input);
  const acpKind = opts.acpKind?.toLowerCase();

  // 1. Shell / command execution
  const commandText =
    readString(inp?.displayCommand) ??
    readString(inp?.command) ??
    readString(inp?.CommandLine) ??
    readString(inp?.cmd);

  if (
    lower === 'bash' ||
    lower === 'exec' ||
    lower === 'run_command' ||
    lower === 'shell' ||
    lower === 'terminal' ||
    acpKind === 'execute' ||
    (commandText !== null && !lower.includes('read') && !lower.includes('edit')) ||
    looksLikeShellCommand(rawName)
  ) {
    const rawCmd = commandText ?? rawName;
    return {
      id: opts.id,
      category: 'command',
      verb: 'Ran',
      verbKey: 'ran',
      target: collapseSingleLine(rawCmd),
      monoTarget: true,
      toolUseId: opts.toolUseId,
      inputText: rawCmd.includes('\n') || rawCmd.length > 90 ? rawCmd : formatJsonOrText(inp),
      running: opts.running,
    };
  }

  // 2. Search (Grep / Glob / WebSearch / ACP search)
  if (
    lower === 'grep' ||
    lower === 'rg' ||
    lower === 'grep_search' ||
    lower === 'glob' ||
    lower === 'find' ||
    lower === 'find_by_name' ||
    lower === 'websearch' ||
    lower === 'web_search' ||
    lower === 'search_web' ||
    acpKind === 'search'
  ) {
    const isWeb = lower.includes('web');
    const isGrep = lower === 'grep' || lower === 'rg' || lower === 'grep_search';
    const pattern = readString(inp?.pattern) ?? readString(inp?.Query) ?? readString(inp?.query);
    const searchPath = readString(inp?.path) ?? readString(inp?.SearchPath) ?? readString(inp?.SearchDirectory);
    const glob = readString(inp?.glob) ?? readString(inp?.Pattern);

    let target = '';
    if (isWeb) {
      target = pattern ? `"${pattern}"` : rawName;
    } else if (isGrep && pattern) {
      target = searchPath ? `${basenameOf(searchPath)} "${pattern}"` : `"${pattern}"`;
    } else if (pattern || glob) {
      const expr = pattern ?? glob ?? '';
      target = searchPath ? `${basenameOf(searchPath)} ${expr}` : expr;
    } else {
      target = rawName;
    }

    return {
      id: opts.id,
      category: 'search',
      verb: isWeb ? 'Search' : isGrep ? 'Grep' : 'Glob',
      verbKey: isWeb ? 'search' : isGrep ? 'grep' : 'glob',
      target: collapseSingleLine(target),
      monoTarget: false,
      toolUseId: opts.toolUseId,
      inputText: formatJsonOrText(inp),
      running: opts.running,
    };
  }

  // 3. File read / directory list / web fetch
  const filePath =
    readString(inp?.file_path) ??
    readString(inp?.filePath) ??
    readString(inp?.path) ??
    readString(inp?.Path) ??
    readString(inp?.AbsolutePath) ??
    readString(inp?.TargetFile);

  const acpFileTitleMatch = /^file\s+(.+)$/i.exec(rawName);
  const acpFileTitlePath = acpFileTitleMatch?.[1]?.trim() || null;

  if (
    lower === 'read' ||
    lower === 'read_file' ||
    lower === 'view_file' ||
    lower === 'ls' ||
    lower === 'list_dir' ||
    lower === 'webfetch' ||
    lower === 'web_fetch' ||
    acpKind === 'read' ||
    acpKind === 'fetch' ||
    (!acpKind && acpFileTitlePath !== null)
  ) {
    const url = readString(inp?.url) ?? readString(inp?.Url);
    const isFetch = lower.includes('fetch') || acpKind === 'fetch';
    const isList = lower === 'ls' || lower === 'list_dir';
    const effectivePath = filePath ?? acpFileTitlePath;
    const target = isFetch
      ? url ?? rawName
      : effectivePath
        ? basenameOf(effectivePath)
        : rawName;

    return {
      id: opts.id,
      category: 'read',
      verb: isFetch ? 'Fetched' : isList ? 'Listed' : 'Read',
      verbKey: isFetch ? 'fetched' : isList ? 'listed' : 'read',
      target: collapseSingleLine(target),
      monoTarget: false,
      toolUseId: opts.toolUseId,
      inputText: effectivePath ?? url ?? formatJsonOrText(inp),
      running: opts.running,
    };
  }

  // 4. File edits / writes / file_change
  if (
    lower === 'edit' ||
    lower === 'multiedit' ||
    lower === 'edit_file' ||
    lower === 'replace_file_content' ||
    lower === 'multi_replace_file_content' ||
    lower === 'write' ||
    lower === 'write_file' ||
    lower === 'write_to_file' ||
    lower === 'file_change' ||
    acpKind === 'edit' ||
    acpKind === 'delete' ||
    acpKind === 'move'
  ) {
    const isWrite = lower.includes('write');
    let target = filePath ? basenameOf(filePath) : '';
    if (!target && Array.isArray(inp?.changes) && inp.changes.length > 0) {
      const first = asRecord(inp.changes[0]);
      const firstPath = readString(first?.path);
      if (firstPath) {
        target = inp.changes.length > 1
          ? `${basenameOf(firstPath)} (+${inp.changes.length - 1})`
          : basenameOf(firstPath);
      }
    }
    return {
      id: opts.id,
      category: 'edit',
      verb: isWrite ? 'Wrote' : 'Edited',
      verbKey: isWrite ? 'wrote' : 'edited',
      target: collapseSingleLine(target || rawName),
      monoTarget: false,
      toolUseId: opts.toolUseId,
      inputText: formatJsonOrText(inp),
      running: opts.running,
    };
  }

  // 5. MCP / generic tool
  const mcp = humanizeMcpName(rawName);
  const detail =
    readString(inp?.description) ??
    readString(inp?.prompt) ??
    readString(inp?.query) ??
    readString(inp?.url) ??
    (filePath ? basenameOf(filePath) : null) ??
    readString(inp?.title);

  if (mcp) {
    const target = [mcp.prefix, detail].filter(Boolean).join(' · ');
    return {
      id: opts.id,
      category: 'other',
      verb: mcp.verb,
      target: collapseSingleLine(target || rawName),
      monoTarget: false,
      toolUseId: opts.toolUseId,
      inputText: formatJsonOrText(inp),
      running: opts.running,
    };
  }

  return {
    id: opts.id,
    category: 'other',
    verb: rawName.length <= 28 ? rawName : 'Tool',
    verbKey: rawName.length <= 28 ? undefined : 'tool',
    target: collapseSingleLine(detail ?? (rawName.length > 28 ? rawName : '')),
    monoTarget: false,
    toolUseId: opts.toolUseId,
    inputText: formatJsonOrText(inp),
    running: opts.running,
  };
}

/**
 * Formats Amp's collapsible group header in the active UI locale:
 * e.g. `Ran 3 commands, ran 1 search, read 2 files` / `运行了 3 条命令，执行了 1 次搜索，读取了 2 个文件`
 */
export function buildActivitySummary(
  steps: readonly ActivityStep[],
  running: boolean,
  locale: SupportedLocale = 'en',
): string {
  let commands = 0;
  let searches = 0;
  let reads = 0;
  let edits = 0;
  let others = 0;
  let thinking = 0;

  for (const step of steps) {
    switch (step.category) {
      case 'command':
        commands += 1;
        break;
      case 'search':
        searches += 1;
        break;
      case 'read':
        reads += 1;
        break;
      case 'edit':
        edits += 1;
        break;
      case 'thinking':
        thinking += 1;
        break;
      default:
        others += 1;
        break;
    }
  }

  const clauses: string[] = [];
  if (commands > 0) {
    clauses.push(
      translate(
        locale,
        selectPluralCategory(commands, locale) === 'one'
          ? 'thread.activity.summary.commandOne'
          : 'thread.activity.summary.commandMany',
        { count: commands },
      ),
    );
  }
  if (searches > 0) {
    clauses.push(
      translate(
        locale,
        selectPluralCategory(searches, locale) === 'one'
          ? 'thread.activity.summary.searchOne'
          : 'thread.activity.summary.searchMany',
        { count: searches },
      ),
    );
  }
  if (reads > 0) {
    clauses.push(
      translate(
        locale,
        selectPluralCategory(reads, locale) === 'one'
          ? 'thread.activity.summary.readOne'
          : 'thread.activity.summary.readMany',
        { count: reads },
      ),
    );
  }
  if (edits > 0) {
    clauses.push(
      translate(
        locale,
        selectPluralCategory(edits, locale) === 'one'
          ? 'thread.activity.summary.editOne'
          : 'thread.activity.summary.editMany',
        { count: edits },
      ),
    );
  }
  if (others > 0) {
    clauses.push(
      translate(
        locale,
        selectPluralCategory(others, locale) === 'one'
          ? 'thread.activity.summary.otherOne'
          : 'thread.activity.summary.otherMany',
        { count: others },
      ),
    );
  }

  if (clauses.length === 0) {
    if (thinking > 0) {
      return translate(
        locale,
        running ? 'thread.activity.summary.thinkingRunning' : 'thread.activity.summary.thinkingDone',
      );
    }
    return translate(
      locale,
      running ? 'thread.activity.summary.workingRunning' : 'thread.activity.summary.workingDone',
    );
  }

  const joined = clauses.join(translate(locale, 'thread.activity.summary.separator'));
  return capitalizeFirstLocalized(joined, locale);
}

/**
 * Formats the activity group header title:
 * - While running: concise status (`Working…` / `Thinking…`), matching the live preview header.
 * - Once completed: full categorized summary (`Ran 3 commands, read 2 files`) for the collapsed row.
 */
export function buildActivityHeaderLabel(
  steps: readonly ActivityStep[],
  running: boolean,
  locale: SupportedLocale = 'en',
): string {
  if (!running) {
    return buildActivitySummary(steps, false, locale);
  }
  const thinkingOnly = steps.length > 0 && steps.every((step) => step.category === 'thinking');
  return translate(
    locale,
    thinkingOnly ? 'thread.activity.summary.thinkingRunning' : 'thread.activity.summary.workingRunning',
  );
}

type TimestampClock = 'host' | 'local';

type FlatEvent =
  | {
      kind: 'user';
      key: string;
      text: string;
      images?: TranscriptUserImage[];
      files?: TranscriptUserFile[];
      automationOrigin?: MessageAutomationOriginInfo;
      sourceId?: string;
      sourceClientId?: string;
      rawContent?: unknown;
      agentMeta?: Record<string, unknown> | null;
      timestampMs?: number;
      clock?: TimestampClock;
    }
  | { kind: 'assistant'; key: string; text: string; timestampMs?: number; clock?: TimestampClock }
  | { kind: 'error'; key: string; text: string; timestampMs?: number; clock?: TimestampClock }
  | {
      kind: 'ask_user';
      key: string;
      requestId?: string;
      classification: AskUserCardClassification;
      timestampMs?: number;
      clock?: TimestampClock;
    }
  | {
      kind: 'plan_review';
      key: string;
      requestId?: string;
      status: TranscriptPlanReviewStatus;
      plan: string;
      planFilePath?: string;
      feedback?: string;
      timestampMs?: number;
      clock?: TimestampClock;
    }
  | {
      kind: 'thinking';
      key: string;
      text: string;
      running?: boolean;
      timestampMs?: number;
      clock?: TimestampClock;
      localAtMs?: number;
      finishedAtMs?: number;
      durationMs?: number;
    }
  | {
      kind: 'tool_use';
      key: string;
      step: ActivityStep;
      toolName?: string;
      toolInput?: unknown;
      rawContent?: unknown;
      agentMeta?: Record<string, unknown> | null;
      sourceId?: string;
      sourceClientId?: string;
      createdAt?: string;
      timestampMs?: number;
      clock?: TimestampClock;
      localAtMs?: number;
    }
  | {
      kind: 'tool_result';
      key: string;
      toolUseId?: string;
      outputText: string;
      isError: boolean;
      rawContent?: unknown;
      sourceId?: string;
      sourceClientId?: string;
      timestampMs?: number;
      clock?: TimestampClock;
    };

function parseTranscriptUserImages(raw: unknown): TranscriptUserImage[] {
  if (!Array.isArray(raw)) return [];
  const out: TranscriptUserImage[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    if (!obj) continue;
    const url = readString(obj.url) ?? readString(obj.path);
    if (!url) continue;
    const name = readString(obj.originalName) ?? readString(obj.name) ?? basenameOf(url);
    const mimeType = readString(obj.mimeType) ?? undefined;
    const size = typeof obj.size === 'number' && Number.isFinite(obj.size) && obj.size > 0 ? obj.size : undefined;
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

function parseTranscriptUserFiles(raw: unknown): TranscriptUserFile[] {
  if (!Array.isArray(raw)) return [];
  const out: TranscriptUserFile[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    if (!obj) continue;
    const path = readString(obj.path) ?? readString(obj.url) ?? '';
    const name = readString(obj.name) ?? readString(obj.originalName) ?? (path ? basenameOf(path) : null);
    if (!name) continue;
    const size = typeof obj.size === 'number' && Number.isFinite(obj.size) && obj.size > 0 ? obj.size : undefined;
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

function readStringRecord(raw: unknown): Record<string, string> | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const out = Object.create(null) as Record<string, string>;
  let count = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') {
      out[k] = v;
      count += 1;
    } else if (Array.isArray(v)) {
      const items = v.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
      if (items.length > 0) {
        out[k] = JSON.stringify(items);
        count += 1;
      }
    }
  }
  return count > 0 ? out : undefined;
}

function flattenMessage(
  msg: RawMessage,
  idx: number,
  pendingInteractionIds?: ReadonlySet<string>,
): FlatEvent[] {
  const key = msg.id || msg.clientId || `msg-${idx}`;
  const role = msg.role;
  const parsed = parseContent(msg.content);
  const msgToolUseId = readString(msg.toolUseId) ?? undefined;

  if (role === 'user') {
    const automationOrigin = extractMessageAutomationOrigin(msg.agentMeta);
    const originField = automationOrigin ? { automationOrigin } : {};
    if (typeof parsed === 'string') {
      return parsed.trim() ? [{ kind: 'user', key, text: parsed, ...originField }] : [];
    }
    if (Array.isArray(parsed)) {
      const recognized: string[] = [];
      const unrecognized: string[] = [];
      const images: TranscriptUserImage[] = [];
      const files: TranscriptUserFile[] = [];
      for (const item of parsed) {
        if (typeof item === 'string') {
          if (item.trim()) recognized.push(item);
          continue;
        }
        const obj = asRecord(item);
        if (obj?.type === 'image') {
          const url = readString(obj.url) ?? readString(obj.path);
          if (url) {
            images.push({
              url,
              name: readString(obj.originalName) ?? readString(obj.name) ?? basenameOf(url),
              ...(readString(obj.mimeType) ? { mimeType: readString(obj.mimeType)! } : {}),
            });
            continue;
          }
        }
        if (obj?.type === 'file') {
          const path = readString(obj.path) ?? readString(obj.url) ?? '';
          const name = readString(obj.originalName) ?? readString(obj.name) ?? (path ? basenameOf(path) : null);
          if (name) {
            files.push({ name, path });
            continue;
          }
        }
        const text = readString(obj?.text) ?? readString(obj?.content);
        if (text) {
          recognized.push(text);
        } else {
          const fallback = formatJsonOrText(item);
          if (fallback) unrecognized.push(fallback);
        }
      }
      if (recognized.length === 0 && images.length === 0 && files.length === 0 && parsed.length > 0) {
        const fallback = formatJsonOrText(parsed);
        return fallback ? [{ kind: 'user', key, text: fallback, ...originField }] : [];
      }
      const parts = [...recognized, ...unrecognized];
      const text = parts.join('\n\n');
      if (!text && images.length === 0 && files.length === 0) return [];
      return [
        {
          kind: 'user',
          key,
          text,
          ...(images.length > 0 ? { images } : {}),
          ...(files.length > 0 ? { files } : {}),
          ...originField,
        },
      ];
    }
    const obj = asRecord(parsed);
    if (obj) {
      const images = parseTranscriptUserImages(obj.images);
      const files = parseTranscriptUserFiles(obj.files);
      const slashRanges = Array.isArray(obj.slashCommandRanges)
        ? (obj.slashCommandRanges as unknown[])
            .map((entry) => asRecord(entry))
            .filter(
              (entry): entry is { start: number; end: number } =>
                entry !== null &&
                typeof entry.start === 'number' &&
                typeof entry.end === 'number' &&
                Number.isInteger(entry.start) &&
                Number.isInteger(entry.end),
            )
        : undefined;
      const rawText = typeof obj.text === 'string' ? obj.text : typeof obj.content === 'string' ? obj.content : null;
      const projectedRawText =
        rawText !== null && slashRanges && slashRanges.length > 0
          ? projectSlashCommandsInText(rawText, slashRanges)
          : rawText;
      if (images.length > 0 || files.length > 0) {
        return [
          {
            kind: 'user',
            key,
            text: projectedRawText?.trim() ? projectedRawText : '',
            ...(images.length > 0 ? { images } : {}),
            ...(files.length > 0 ? { files } : {}),
            ...originField,
          },
        ];
      }
      const text =
        (projectedRawText && projectedRawText.trim() ? projectedRawText.trim() : null) ??
        readString(obj.text) ??
        readString(obj.content) ??
        formatJsonOrText(parsed);
      return text ? [{ kind: 'user', key, text, ...originField }] : [];
    }
    const text = formatJsonOrText(parsed);
    return text ? [{ kind: 'user', key, text, ...originField }] : [];
  }

  if (role === 'thinking') {
    const obj = asRecord(parsed);
    const text =
      typeof parsed === 'string'
        ? parsed.trim()
        : readString(obj?.thinking) ??
          readString(obj?.text) ??
          formatJsonOrText(parsed) ??
          '';
    if (!text) return [];
    const finishedAtMs = parseMessageTimestamp(obj?.finishedAt) ?? undefined;
    const durationMs =
      typeof obj?.durationMs === 'number' && Number.isFinite(obj.durationMs) && obj.durationMs > 0
        ? obj.durationMs
        : undefined;
    return [
      {
        kind: 'thinking',
        key,
        text,
        ...(finishedAtMs !== undefined ? { finishedAtMs } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      },
    ];
  }

  if (role === 'tool_use') {
    const obj = asRecord(parsed);
    const toolUseId = msgToolUseId ?? readString(obj?.toolUseId) ?? readString(obj?.id) ?? undefined;
    const toolName =
      readString(obj?.toolName) ??
      readString(obj?.name) ??
      (typeof parsed === 'string' ? parsed.trim() : null) ??
      'Tool';
    const acpKind = readString(obj?.acpKind) ?? undefined;
    const input = obj ? (obj.input ?? obj.arguments ?? obj.args ?? null) : null;
    return [
      {
        kind: 'tool_use',
        key,
        step: describeToolCall({ id: key, toolName, input, acpKind, toolUseId }),
        toolName,
        toolInput: input,
        rawContent: parsed,
      },
    ];
  }

  if (role === 'tool_result') {
    const obj = asRecord(parsed);
    const toolUseId = msgToolUseId ?? readString(obj?.toolUseId) ?? readString(obj?.tool_use_id) ?? undefined;
    const { text, isError } = extractToolOutputText(parsed);
    return [{ kind: 'tool_result', key, toolUseId, outputText: text, isError, rawContent: parsed }];
  }

  if (role === 'ask_user') {
    const obj = asRecord(parsed);
    if (!obj) return [];
    const requestId = readString(obj.requestId) ?? undefined;
    const rawStatus = readString(obj.status);
    if (
      rawStatus === 'pending' &&
      (pendingInteractionIds === undefined || !requestId || pendingInteractionIds.has(requestId))
    ) {
      return [];
    }
    const questions = normalizeAskQuestions(obj.questions);
    const answers = readStringRecord(obj.answers);
    const skippedKeys = normalizeAskSkippedKeys(obj.skippedKeys);
    const answeredBy = normalizeAskQuestionResponder(obj.answeredBy);
    const withdrawalReason = rawStatus === 'cancelled' ? (readString(obj.withdrawalReason) ?? undefined) : undefined;
    const legacyQuestion = readString(obj.question) ?? undefined;
    const legacyReply = readString(obj.reply);
    const effectiveStatus = rawStatus === 'answered' ? 'answered' : 'expired';
    const classification = classifyAskUserCard({
      status: effectiveStatus,
      questions,
      legacyQuestion,
      legacyReply,
      answers,
      skippedKeys,
      withdrawalReason,
      answeredBy,
    });
    if (classification.items.length === 0) return [];
    return [
      {
        kind: 'ask_user',
        key,
        ...(requestId ? { requestId } : {}),
        classification,
      },
    ];
  }

  if (role === 'plan_review') {
    const obj = asRecord(parsed);
    if (!obj) return [];
    const requestId = readString(obj.requestId) ?? undefined;
    const rawStatus = readString(obj.status);
    if (
      rawStatus === 'pending' &&
      (pendingInteractionIds === undefined || !requestId || pendingInteractionIds.has(requestId))
    ) {
      return [];
    }
    const status: TranscriptPlanReviewStatus =
      rawStatus === 'approved' || rawStatus === 'revised' || rawStatus === 'cancelled'
        ? rawStatus
        : 'expired';
    const plan = readString(obj.plan) ?? '';
    const planFilePath = readString(obj.planFilePath) ?? undefined;
    const feedback = readString(obj.feedback) ?? undefined;
    if (!plan && !feedback) return [];
    return [
      {
        kind: 'plan_review',
        key,
        ...(requestId ? { requestId } : {}),
        status,
        plan,
        ...(planFilePath ? { planFilePath } : {}),
        ...(feedback ? { feedback } : {}),
      },
    ];
  }

  if (role === 'error') {
    const text =
      typeof parsed === 'string'
        ? parsed.trim()
        : readString(asRecord(parsed)?.message) ??
          readString(asRecord(parsed)?.text) ??
          formatJsonOrText(parsed) ??
          '';
    return text ? [{ kind: 'error', key, text }] : [];
  }

  // Assistant (or generic) messages: may be plain string, object, or Anthropic content-block array.
  if (typeof parsed === 'string') {
    return parsed.trim() ? [{ kind: 'assistant', key, text: parsed }] : [];
  }

  if (Array.isArray(parsed)) {
    const events: FlatEvent[] = [];
    const unrecognizedItems: Array<{ key: string; item: unknown }> = [];
    parsed.forEach((item, bIdx) => {
      const bKey = `${key}-${bIdx}`;
      if (typeof item === 'string') {
        if (item.trim()) events.push({ kind: 'assistant', key: bKey, text: item });
        return;
      }
      const obj = asRecord(item);
      if (!obj) {
        unrecognizedItems.push({ key: bKey, item });
        return;
      }
      if (obj.type === 'text' && typeof obj.text === 'string') {
        if (obj.text.trim()) events.push({ kind: 'assistant', key: bKey, text: obj.text });
      } else if (obj.type === 'thinking') {
        const body = readString(obj.thinking) ?? readString(obj.text);
        if (body) {
          const finishedAtMs = parseMessageTimestamp(obj.finishedAt) ?? undefined;
          const durationMs =
            typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs) && obj.durationMs > 0
              ? obj.durationMs
              : undefined;
          events.push({
            kind: 'thinking',
            key: bKey,
            text: body,
            ...(finishedAtMs !== undefined ? { finishedAtMs } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
          });
        }
      } else if (obj.type === 'tool_use') {
        const toolUseId = readString(obj.id) ?? readString(obj.toolUseId) ?? undefined;
        const toolName = readString(obj.name) ?? readString(obj.toolName) ?? 'Tool';
        const acpKind = readString(obj.acpKind) ?? undefined;
        const input = obj.input ?? null;
        events.push({
          kind: 'tool_use',
          key: bKey,
          step: describeToolCall({ id: bKey, toolName, input, acpKind, toolUseId }),
          toolName,
          toolInput: input,
          rawContent: obj,
        });
      } else if (obj.type === 'tool_result') {
        const toolUseId = readString(obj.tool_use_id) ?? readString(obj.toolUseId) ?? undefined;
        const { text, isError } = extractToolOutputText(obj);
        events.push({ kind: 'tool_result', key: bKey, toolUseId, outputText: text, isError, rawContent: obj });
      } else {
        unrecognizedItems.push({ key: bKey, item: obj });
      }
    });
    if (events.length === 0 && parsed.length > 0) {
      const fallback = formatJsonOrText(parsed);
      if (fallback) {
        return [{ kind: 'assistant', key, text: `\`\`\`json\n${fallback}\n\`\`\`` }];
      }
    } else if (unrecognizedItems.length > 0) {
      for (const entry of unrecognizedItems) {
        const fallback = formatJsonOrText(entry.item);
        if (fallback) {
          events.push({ kind: 'assistant', key: entry.key, text: `\`\`\`json\n${fallback}\n\`\`\`` });
        }
      }
    }
    return events;
  }

  const obj = asRecord(parsed);
  if (obj) {
    if (obj.toolName || (obj.name && obj.input !== undefined)) {
      const toolUseId = msgToolUseId ?? readString(obj.toolUseId) ?? readString(obj.id) ?? undefined;
      const toolName = readString(obj.toolName) ?? readString(obj.name) ?? 'Tool';
      const acpKind = readString(obj.acpKind) ?? undefined;
      const input = obj.input ?? null;
      return [
        {
          kind: 'tool_use',
          key,
          step: describeToolCall({ id: key, toolName, input, acpKind, toolUseId }),
          toolName,
          toolInput: input,
          rawContent: obj,
        },
      ];
    }
    const textCandidate = readString(obj.text) ?? readString(obj.message) ?? readString(obj.content);
    if (textCandidate) {
      return [{ kind: 'assistant', key, text: textCandidate }];
    }
    // Preserve unrecognized assistant JSON replies (e.g. `{"result": 42}`) as a fenced JSON block
    // rather than silently dropping the message from the transcript.
    const fallbackJson = formatJsonOrText(obj);
    if (fallbackJson) {
      return [{ kind: 'assistant', key, text: `\`\`\`json\n${fallbackJson}\n\`\`\`` }];
    }
  }

  return [];
}

/**
 * Converts persisted messages + live streaming state into grouped Amp-style transcript items.
 */
export interface BuildTranscriptOptions {
  pendingInteractionIds?: ReadonlySet<string>;
  taskHistoryMayBeIncomplete?: boolean;
}

function isSubagentToolMeta(meta: Record<string, unknown> | null | undefined): boolean {
  if (!meta) return false;
  const explicit = meta.parentToolUseId ?? meta.parent_tool_use_id;
  if (typeof explicit === 'string' && explicit.trim().length > 0) {
    return true;
  }
  const parentUuid = typeof meta.parentUuid === 'string' ? meta.parentUuid.trim() : '';
  return parentUuid.length > 0 && isSubagentParentToolUseId(parentUuid);
}

function isRecognizedPlanPayload(toolName: string | undefined, toolInput: unknown): boolean {
  if (!isAgentPlanToolName(toolName)) return false;
  if (toolName === 'TaskCreate' || toolName === 'TaskUpdate' || toolName === 'TaskList' || toolName === 'TaskGet') {
    return true;
  }
  if (extractPlanTodos(toolName, toolInput) !== null) return true;
  const rec = asRecord(toolInput);
  if (!rec) return false;
  if (toolName === 'TodoWrite') return Array.isArray(rec.todos);
  if (toolName === 'update_plan') return Array.isArray(rec.plan) || Array.isArray(rec.items);
  return false;
}

export function buildTranscriptItems(
  messages: readonly RawMessage[],
  streaming?: LiveStreamingInput | null,
  inTurn = false,
  options?: BuildTranscriptOptions,
): TranscriptItem[] {
  const flat: FlatEvent[] = [];
  const persistedAssistantById = new Map<string, Extract<FlatEvent, { kind: 'assistant' }>>();
  const persistedToolByIdSinceUser = new Map<string, Extract<FlatEvent, { kind: 'tool_use' }>>();
  const persistedToolsBySigSinceUser = new Map<string, Array<Extract<FlatEvent, { kind: 'tool_use' }>>>();
  const persistedThinkingByIdSinceUser = new Map<string, Extract<FlatEvent, { kind: 'thinking' }>>();

  const toolSignature = (step: Pick<ActivityStep, 'category' | 'verb' | 'target'>) =>
    `${step.category}\0${step.verb}\0${step.target}`;

  const attachLocalAtMs = (
    ev: Extract<FlatEvent, { kind: 'thinking' | 'tool_use' }>,
    atMs?: number,
  ) => {
    if (atMs === undefined || !Number.isFinite(atMs)) return;
    ev.localAtMs = ev.localAtMs === undefined ? atMs : Math.min(ev.localAtMs, atMs);
  };

  messages.forEach((msg, idx) => {
    const ts = parseMessageTimestamp(msg.createdAt) ?? undefined;
    const msgAgentMeta = asRecord(msg.agentMeta);
    const msgCreatedAt =
      typeof msg.createdAt === 'string'
        ? msg.createdAt
        : typeof msg.createdAt === 'number' && Number.isFinite(msg.createdAt)
          ? new Date(msg.createdAt > 0 && msg.createdAt < 1e12 ? msg.createdAt * 1000 : msg.createdAt).toISOString()
          : undefined;
    const events = flattenMessage(msg, idx, options?.pendingInteractionIds);
    for (const ev of events) {
      if (ts !== undefined) {
        ev.timestampMs = ts;
        ev.clock = 'host';
      } else if (ev.kind === 'thinking' && ev.finishedAtMs !== undefined) {
        ev.clock = 'host';
      }
      if (ev.kind === 'user') {
        ev.sourceId = typeof msg.id === 'string' ? msg.id : undefined;
        ev.sourceClientId = typeof msg.clientId === 'string' ? msg.clientId : undefined;
        ev.rawContent = msg.content;
        ev.agentMeta = msgAgentMeta;
        persistedToolByIdSinceUser.clear();
        persistedToolsBySigSinceUser.clear();
        persistedThinkingByIdSinceUser.clear();
      } else if (ev.kind === 'assistant') {
        if (typeof msg.id === 'string' && msg.id) persistedAssistantById.set(msg.id, ev);
        if (typeof msg.clientId === 'string' && msg.clientId) persistedAssistantById.set(msg.clientId, ev);
      } else if (ev.kind === 'tool_use') {
        ev.sourceId = typeof msg.id === 'string' ? msg.id : undefined;
        // Only single `tool_use` rows own `msg.clientId`; multi-block assistant tool blocks
        // keep per-block identity (`toolUseId` or `ev.key`) so sibling blocks never collide.
        ev.sourceClientId =
          msg.role === 'tool_use' && typeof msg.clientId === 'string' ? msg.clientId : undefined;
        ev.agentMeta = msgAgentMeta;
        ev.createdAt = msgCreatedAt;
        if (ev.step.toolUseId) {
          persistedToolByIdSinceUser.set(ev.step.toolUseId, ev);
        }
        const sig = toolSignature(ev.step);
        const list = persistedToolsBySigSinceUser.get(sig);
        if (list) list.push(ev);
        else persistedToolsBySigSinceUser.set(sig, [ev]);
      } else if (ev.kind === 'tool_result') {
        ev.sourceId = typeof msg.id === 'string' ? msg.id : undefined;
        ev.sourceClientId = typeof msg.clientId === 'string' ? msg.clientId : undefined;
      } else if (ev.kind === 'thinking') {
        if (typeof msg.id === 'string' && msg.id) persistedThinkingByIdSinceUser.set(msg.id, ev);
        if (typeof msg.clientId === 'string' && msg.clientId) persistedThinkingByIdSinceUser.set(msg.clientId, ev);
      }
    }
    flat.push(...events);
  });

  const mergeToolClassification = (
    persisted: Extract<FlatEvent, { kind: 'tool_use' }>,
    live: ActivityStep,
    liveInput: unknown,
    liveUpdated = false,
  ) => {
    const persistedStep = persisted.step;
    const canAdoptLiveInput =
      liveUpdated || !persistedStep.inputText;
    // Desktop's persisted tool_use rows omit `acpKind`, so an ACP tool titled e.g. `Edit main.ts`
    // can deserialize as generic `other`. Preserve the live event's richer classification without
    // overwriting newer persisted ACP input patches (`acpInputPatch`) with an older initial live event.
    if (persistedStep.category === 'other' && live.category !== 'other') {
      persistedStep.category = live.category;
      persistedStep.verb = live.verb;
      persistedStep.verbKey = live.verbKey;
      persistedStep.monoTarget = live.monoTarget;
      if (canAdoptLiveInput || persistedStep.inputText === live.inputText) {
        persistedStep.target = live.target;
      }
    }
    if (canAdoptLiveInput && live.inputText && live.inputText !== persistedStep.inputText) {
      persistedStep.inputText = live.inputText;
      if (live.target && live.category === persistedStep.category) {
        persistedStep.target = live.target;
      }
    }
    if (canAdoptLiveInput && liveInput !== undefined && liveInput !== null) {
      persisted.toolInput = liveInput;
      const rawObj = asRecord(persisted.rawContent);
      persisted.rawContent = rawObj
        ? { ...rawObj, input: liveInput, ...(liveUpdated ? { terminalPlanSnapshot: false } : {}) }
        : { toolName: persisted.toolName, input: liveInput };
    }
    if (live.settled) {
      persistedStep.settled = true;
      persistedStep.running = false;
      if (live.outputText !== undefined && persistedStep.outputText === undefined) {
        persistedStep.outputText = live.outputText;
      }
      if (live.isError !== undefined && persistedStep.isError === undefined) {
        persistedStep.isError = live.isError;
      }
    }
  };

  const reconcileLiveTool = (
    step: ActivityStep,
    liveInput: unknown,
    liveUpdated = false,
  ): Extract<FlatEvent, { kind: 'tool_use' }> | null => {
    if (step.toolUseId) {
      const matched = persistedToolByIdSinceUser.get(step.toolUseId);
      if (!matched) {
        return null;
      }
      const persistedSig = toolSignature(matched.step);
      const list = persistedToolsBySigSinceUser.get(persistedSig);
      if (list) {
        const idx = list.indexOf(matched);
        if (idx >= 0) list.splice(idx, 1);
      }
      mergeToolClassification(matched, step, liveInput, liveUpdated);
      return matched;
    }
    const sig = toolSignature(step);
    const list = persistedToolsBySigSinceUser.get(sig);
    const matched = list && list.length > 0 ? list.shift()! : null;
    if (matched) {
      mergeToolClassification(matched, step, liveInput, liveUpdated);
    }
    return matched;
  };

  if (streaming) {
    if (streaming.timeline && streaming.timeline.length > 0) {
      type ResolvedTimelineSlot =
        | { kind: 'matched_activity'; anchor: Extract<FlatEvent, { kind: 'thinking' | 'tool_use' }> }
        | { kind: 'matched_text'; anchor: Extract<FlatEvent, { kind: 'assistant' }> }
        | { kind: 'insert'; event: FlatEvent };

      const resolvedSlots: ResolvedTimelineSlot[] = [];
      for (const entry of streaming.timeline) {
        const atMs =
          typeof entry.atMs === 'number' && Number.isFinite(entry.atMs) ? entry.atMs : undefined;
        if (entry.kind === 'thinking') {
          if (!entry.text.trim()) continue;
          const matchedThinking = entry.blockId
            ? persistedThinkingByIdSinceUser.get(entry.blockId)
            : undefined;
          if (matchedThinking) {
            attachLocalAtMs(matchedThinking, atMs);
            resolvedSlots.push({ kind: 'matched_activity', anchor: matchedThinking });
            continue;
          }
          resolvedSlots.push({
            kind: 'insert',
            event: {
              kind: 'thinking',
              key: entry.key,
              text: entry.text,
              running: false,
              ...(atMs !== undefined ? { timestampMs: atMs, clock: 'local' as const } : {}),
            },
          });
        } else if (entry.kind === 'tool_use') {
          const parsedInput =
            entry.tool.input !== undefined ? entry.tool.input : parseContent(entry.tool.detail ?? null);
          const step = describeToolCall({
            id: entry.key,
            toolName: entry.tool.name,
            input: parsedInput,
            acpKind: entry.tool.acpKind,
            toolUseId: entry.tool.toolUseId,
            running: false,
          });
          if (entry.tool.settled) {
            step.settled = true;
            if (entry.tool.outputText !== undefined) step.outputText = entry.tool.outputText;
            if (entry.tool.isError !== undefined) step.isError = entry.tool.isError;
          }
          const matchedTool = reconcileLiveTool(step, parsedInput, Boolean(entry.updatedLive));
          if (matchedTool) {
            attachLocalAtMs(matchedTool, atMs);
            resolvedSlots.push({ kind: 'matched_activity', anchor: matchedTool });
            continue;
          }
          resolvedSlots.push({
            kind: 'insert',
            event: {
              kind: 'tool_use',
              key: entry.key,
              step,
              toolName: entry.tool.name,
              toolInput: parsedInput,
              rawContent: { toolName: entry.tool.name, input: parsedInput },
              sourceClientId: entry.tool.persistId ?? undefined,
              agentMeta: entry.tool.agentMeta ?? null,
              ...(atMs !== undefined ? { timestampMs: atMs, clock: 'local' as const } : {}),
            },
          });
        } else if (entry.kind === 'text') {
          const matchedAssistant = entry.persistId
            ? persistedAssistantById.get(entry.persistId)
            : undefined;
          if (entry.reconciled) {
            if (matchedAssistant) {
              resolvedSlots.push({ kind: 'matched_text', anchor: matchedAssistant });
            }
            continue;
          }
          if (!entry.text.trim()) continue;
          if (matchedAssistant) {
            if (matchedAssistant.text !== entry.text) {
              matchedAssistant.text = entry.text;
            }
            resolvedSlots.push({ kind: 'matched_text', anchor: matchedAssistant });
            continue;
          }
          resolvedSlots.push({
            kind: 'insert',
            event: {
              kind: 'assistant',
              key: entry.key,
              text: entry.text,
              ...(atMs !== undefined ? { timestampMs: atMs, clock: 'local' as const } : {}),
            },
          });
        }
      }

      // Compute insertion anchors in reverse timeline order:
      // - Activity inserts (`thinking` / `tool_use`) anchor before the next matched activity OR text row.
      // - Unpersisted text inserts anchor before the next matched activity row (so `text -> thinking`
      //   doesn't flip when only `thinking` persists), but never before an older matched text row.
      let nextAnyAnchor: FlatEvent | null = null;
      let nextActivityAnchor: Extract<FlatEvent, { kind: 'thinking' | 'tool_use' }> | null = null;
      const nextAnchors: Array<FlatEvent | null> = new Array(resolvedSlots.length).fill(null);
      for (let i = resolvedSlots.length - 1; i >= 0; i -= 1) {
        const slot = resolvedSlots[i]!;
        if (slot.kind === 'matched_activity') {
          if (
            slot.anchor.kind === 'thinking' &&
            nextActivityAnchor &&
            nextActivityAnchor.kind === 'tool_use' &&
            slot.anchor.timestampMs !== undefined &&
            nextActivityAnchor.timestampMs !== undefined &&
            slot.anchor.timestampMs <= nextActivityAnchor.timestampMs
          ) {
            const thIdx = flat.indexOf(slot.anchor);
            const toolIdx = flat.indexOf(nextActivityAnchor);
            if (thIdx > toolIdx && toolIdx >= 0) {
              flat.splice(thIdx, 1);
              flat.splice(toolIdx, 0, slot.anchor);
            }
          }
          nextActivityAnchor = slot.anchor;
          nextAnyAnchor = slot.anchor;
        } else if (slot.kind === 'matched_text') {
          nextActivityAnchor = null;
          nextAnyAnchor = slot.anchor;
        } else if (slot.event.kind === 'thinking' || slot.event.kind === 'tool_use') {
          nextAnchors[i] = nextAnyAnchor;
        } else {
          // Assistant text insert anchors only ahead of a subsequent matched activity row,
          // never ahead of an older matched assistant row (e.g. a late correction).
          nextAnchors[i] = nextActivityAnchor;
        }
      }

      for (let i = 0; i < resolvedSlots.length; i += 1) {
        const slot = resolvedSlots[i]!;
        if (slot.kind !== 'insert') continue;
        let anchor = nextAnchors[i];
        if (!anchor && slot.event.kind === 'tool_use' && slot.event.step.toolUseId) {
          const insertedToolUseId = slot.event.step.toolUseId;
          const matchingResult = flat.find(
            (ev) => ev.kind === 'tool_result' && ev.toolUseId === insertedToolUseId,
          );
          if (matchingResult) anchor = matchingResult;
        }
        if (anchor) {
          const anchorIdx = flat.indexOf(anchor);
          if (anchorIdx >= 0) {
            flat.splice(anchorIdx, 0, slot.event);
            continue;
          }
        }
        flat.push(slot.event);
      }
    } else {
      const hasLiveText = Boolean(streaming.text.trim());
      const liveTs =
        typeof streaming.startedAtMs === 'number' && Number.isFinite(streaming.startedAtMs)
          ? streaming.startedAtMs
          : undefined;
      const liveTextTs =
        typeof streaming.textStartedAtMs === 'number' && Number.isFinite(streaming.textStartedAtMs)
          ? streaming.textStartedAtMs
          : undefined;
      const textPrecedesActivity =
        hasLiveText && liveTs !== undefined && liveTextTs !== undefined && liveTextTs < liveTs;
      let attachedLiveStartTs = false;
      const nextLiveTs = (): number | undefined => {
        if (liveTs === undefined || attachedLiveStartTs) return undefined;
        attachedLiveStartTs = true;
        return liveTs;
      };

      const pushLiveText = () => {
        if (!hasLiveText) return;
        flat.push({
          kind: 'assistant',
          key: 'live-text',
          text: streaming.text,
          ...(liveTextTs !== undefined ? { timestampMs: liveTextTs, clock: 'local' as const } : {}),
        });
      };

      const pushLiveThinking = () => {
        if (!streaming.thinking.trim()) return;
        const ts = nextLiveTs();
        flat.push({
          kind: 'thinking',
          key: 'live-thinking',
          text: streaming.thinking,
          running: false,
          ...(ts !== undefined ? { timestampMs: ts, clock: 'local' as const } : {}),
        });
      };

      const pushLiveTools = () => {
        streaming.tools.forEach((tool, idx) => {
          const parsedInput = tool.input !== undefined ? tool.input : parseContent(tool.detail ?? null);
          const step = describeToolCall({
            id: `live-tool-${idx}`,
            toolName: tool.name,
            input: parsedInput,
            acpKind: tool.acpKind,
            toolUseId: tool.toolUseId,
            running: false,
          });
          if (tool.settled) {
            step.settled = true;
            if (tool.outputText !== undefined) step.outputText = tool.outputText;
            if (tool.isError !== undefined) step.isError = tool.isError;
          }
          const matched = reconcileLiveTool(step, parsedInput);
          if (matched) {
            attachLocalAtMs(matched, nextLiveTs());
            return;
          }
          const ts = nextLiveTs();
          flat.push({
            kind: 'tool_use',
            key: `live-tool-${idx}`,
            step,
            toolName: tool.name,
            toolInput: parsedInput,
            rawContent: { toolName: tool.name, input: parsedInput },
            sourceClientId: tool.persistId ?? undefined,
            agentMeta: tool.agentMeta ?? null,
            ...(ts !== undefined ? { timestampMs: ts, clock: 'local' as const } : {}),
          });
        });
      };

      if (textPrecedesActivity) {
        pushLiveText();
      }
      if (streaming.thinkingAtTail) {
        pushLiveTools();
        pushLiveThinking();
      } else {
        pushLiveThinking();
        pushLiveTools();
      }
      if (!textPrecedesActivity) {
        pushLiveText();
      }
    }
  }

  interface ClockRange {
    start?: number;
    end?: number;
    count: number;
    hasEnd: boolean;
  }

  interface PendingActivityGroup {
    key: string;
    steps: ActivityStep[];
    running: boolean;
    host: ClockRange;
    local: ClockRange;
    fallbackDurationMs?: number;
  }

  const items: TranscriptItem[] = [];
  const stepByToolUseId = new Map<string, { step: ActivityStep; group: PendingActivityGroup }>();
  const activeTurnActivityGroups: Array<{
    item: Extract<TranscriptItem, { kind: 'activity' }>;
    group: PendingActivityGroup;
  }> = [];
  let currentGroup: PendingActivityGroup | null = null;
  let lastToolStep: { step: ActivityStep; group: PendingActivityGroup } | null = null;

  const settleActiveTurnActivityGroups = () => {
    for (const entry of activeTurnActivityGroups) {
      entry.group.running = false;
      entry.item.running = false;
      for (const step of entry.group.steps) {
        if (step.running) {
          step.running = false;
          if (step.category === 'thinking' && step.verbKey === 'thinking') {
            step.verb = 'Thought';
            step.verbKey = 'thought';
          }
        }
      }
    }
    activeTurnActivityGroups.length = 0;
  };

  const recordClockTimestamp = (range: ClockRange, ts?: number, isEnd = false) => {
    if (ts === undefined || !Number.isFinite(ts)) return;
    range.start = range.start === undefined ? ts : Math.min(range.start, ts);
    range.end = range.end === undefined ? ts : Math.max(range.end, ts);
    range.count += 1;
    if (isEnd) range.hasEnd = true;
  };

  const recordGroupTimestamp = (
    group: PendingActivityGroup,
    ts?: number,
    clock: TimestampClock = 'host',
    isEnd = false,
  ) => {
    recordClockTimestamp(clock === 'local' ? group.local : group.host, ts, isEnd);
  };

  const flushGroup = (opts?: {
    settle?: boolean;
    settleThinkingOnly?: boolean;
    trackInActiveTurn?: boolean;
    closingTimestampMs?: number;
    closingClock?: TimestampClock;
  }) => {
    if (opts?.settle) {
      settleActiveTurnActivityGroups();
    }
    if (currentGroup && currentGroup.steps.length > 0) {
      if (opts?.settle) {
        currentGroup.running = false;
        for (const step of currentGroup.steps) {
          if (step.running) {
            step.running = false;
            if (step.category === 'thinking' && step.verbKey === 'thinking') {
              step.verb = 'Thought';
              step.verbKey = 'thought';
            }
          }
        }
        if (opts.closingTimestampMs !== undefined) {
          const closingRange = opts.closingClock === 'local' ? currentGroup.local : currentGroup.host;
          if (closingRange.start !== undefined && opts.closingTimestampMs >= closingRange.start) {
            closingRange.end = Math.max(closingRange.end ?? opts.closingTimestampMs, opts.closingTimestampMs);
            closingRange.count += 1;
            closingRange.hasEnd = true;
          }
        }
      } else if (opts?.settleThinkingOnly) {
        currentGroup.running = false;
        for (const step of currentGroup.steps) {
          if (step.category === 'thinking' && step.running) {
            step.running = false;
            if (step.verbKey === 'thinking') {
              step.verb = 'Thought';
              step.verbKey = 'thought';
            }
          }
        }
      }
      const hostDurationMs =
        !currentGroup.running &&
        currentGroup.host.start !== undefined &&
        currentGroup.host.end !== undefined &&
        currentGroup.host.count >= 2
          ? Math.max(0, currentGroup.host.end - currentGroup.host.start)
          : undefined;
      const localDurationMs =
        !currentGroup.running &&
        currentGroup.local.start !== undefined &&
        currentGroup.local.end !== undefined &&
        currentGroup.local.count >= 2
          ? Math.max(0, currentGroup.local.end - currentGroup.local.start)
          : undefined;
      const durationMs =
        hostDurationMs !== undefined && currentGroup.host.hasEnd
          ? hostDurationMs
          : localDurationMs !== undefined && currentGroup.local.hasEnd
            ? localDurationMs
            : hostDurationMs !== undefined
              ? hostDurationMs
              : localDurationMs !== undefined
                ? localDurationMs
                : !currentGroup.running && currentGroup.fallbackDurationMs !== undefined
                  ? currentGroup.fallbackDurationMs
                  : undefined;
      const startedAtMs = currentGroup.running
        ? currentGroup.local.start
        : (currentGroup.host.start ?? currentGroup.local.start);
      const item: Extract<TranscriptItem, { kind: 'activity' }> = {
        kind: 'activity',
        key: currentGroup.key,
        steps: currentGroup.steps,
        running: currentGroup.running,
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
      items.push(item);
      if (opts?.trackInActiveTurn) {
        activeTurnActivityGroups.push({ item, group: currentGroup });
      }
    }
    currentGroup = null;
  };

  const ensureGroup = (key: string, running = false): PendingActivityGroup => {
    if (!currentGroup) {
      currentGroup = {
        key: `act-${key}`,
        steps: [],
        running,
        host: { count: 0, hasEnd: false },
        local: { count: 0, hasEnd: false },
      };
    } else if (running) {
      currentGroup.running = true;
    }
    return currentGroup;
  };

  // Derive inline Agent Task List insertions via `@cindy/maker-shared/message-render` so
  // TodoWrite, Codex/ACP update_plan, and Claude Task* calls match Desktop's exact grouping.
  // Use a block identity shared by both live and persisted projections (`tool-${toolUseId}` when
  // available, falling back to `sourceClientId` for single rows or `ev.key` for unkeyed blocks)
  // so React preserves `AgentPlanCard` collapse state across persistence while keeping sibling
  // blocks in multi-block assistant messages distinct.
  const planBlockIdentity = (ev: Extract<FlatEvent, { kind: 'tool_use' }>): string =>
    ev.step.toolUseId ? `tool-${ev.step.toolUseId}` : (ev.sourceClientId || ev.key);

  const planSourceMessages: MessageRenderSourceMessageLike[] = flat.map((ev) => {
    if (ev.kind === 'user') {
      return {
        id: ev.sourceId,
        clientId: ev.key,
        role: 'user',
        content: ev.rawContent ?? ev.text,
        agentMeta: ev.agentMeta ?? null,
        ...(ev.automationOrigin ? { automationOrigin: ev.automationOrigin } : {}),
      };
    }
    if (ev.kind === 'tool_use') {
      const blockId = planBlockIdentity(ev);
      return {
        id: blockId,
        clientId: blockId,
        role: 'tool_use',
        toolName: ev.toolName ?? null,
        toolInput: ev.toolInput,
        toolUseId: ev.step.toolUseId ?? null,
        content: ev.rawContent,
        agentMeta: ev.agentMeta ?? null,
        createdAt: ev.createdAt,
      };
    }
    if (ev.kind === 'tool_result') {
      return {
        id: ev.sourceId,
        clientId: ev.key,
        role: 'tool_result',
        toolUseId: ev.toolUseId ?? null,
        content: ev.rawContent ?? ev.outputText,
      };
    }
    return { id: ev.key, role: ev.kind };
  });

  const planInsertAt = findMessageTodoInsertions(planSourceMessages, {
    taskHistoryMayBeIncomplete: options?.taskHistoryMayBeIncomplete === true,
  });
  const latestPlanState = getLatestMessageTodoState(planSourceMessages, {
    taskHistoryMayBeIncomplete: options?.taskHistoryMayBeIncomplete === true,
  });

  // Match Desktop MessageStream's completeness check: when the loaded window may omit earlier
  // Claude `TaskCreate` rows (`taskHistoryMayBeIncomplete`), drop unresolved partial `task`
  // checklists until older history pages backfill their earlier tasks.
  if (options?.taskHistoryMayBeIncomplete === true) {
    let hasTaskInsertion = false;
    for (const insertion of planInsertAt.values()) {
      if (insertion.source === 'task') {
        hasTaskInsertion = true;
        break;
      }
    }
    if (hasTaskInsertion) {
      const planToolUseCountAtInsertion = new Map<number, number>();
      const toolResultsByUseId = new Map<
        string,
        Array<{ index: number; message: MessageRenderSourceMessageLike }>
      >();
      const planToolUseIds: string[] = [];
      for (let messageIndex = 0; messageIndex < planSourceMessages.length; messageIndex += 1) {
        const message = planSourceMessages[messageIndex]!;
        if (message.role === 'tool_result' && typeof message.toolUseId === 'string' && message.toolUseId) {
          const results = toolResultsByUseId.get(message.toolUseId) ?? [];
          results.push({ index: messageIndex, message });
          toolResultsByUseId.set(message.toolUseId, results);
        }
        if (
          isAgentPlanToolName(message.toolName ?? undefined) &&
          typeof message.toolUseId === 'string' &&
          message.toolUseId.length > 0
        ) {
          planToolUseIds.push(message.toolUseId);
        }
        if (planInsertAt.has(messageIndex)) {
          planToolUseCountAtInsertion.set(messageIndex, planToolUseIds.length);
        }
      }
      for (const [index, insertion] of [...planInsertAt.entries()]) {
        if (insertion.source !== 'task') continue;
        const prefix = planSourceMessages.slice(0, index + 1);
        const prefixPlanToolUseIds = new Set<string>();
        const planToolUseCount = planToolUseCountAtInsertion.get(index) ?? 0;
        for (let planIndex = 0; planIndex < planToolUseCount; planIndex += 1) {
          prefixPlanToolUseIds.add(planToolUseIds[planIndex]!);
        }
        const lateResults: Array<{ index: number; message: MessageRenderSourceMessageLike }> = [];
        for (const toolUseId of prefixPlanToolUseIds) {
          for (const result of toolResultsByUseId.get(toolUseId) ?? []) {
            if (result.index > index) lateResults.push(result);
          }
        }
        if (lateResults.length > 1) lateResults.sort((left, right) => left.index - right.index);
        const validationMessages = [...prefix, ...lateResults.map((entry) => entry.message)];
        const stateAtInsertion = getLatestMessageTodoState(validationMessages, {
          taskHistoryMayBeIncomplete: true,
        });
        if (!stateAtInsertion.isResolved || stateAtInsertion.latestInsertionIndex !== index) {
          planInsertAt.delete(index);
        }
      }
    }
  }

  const consumedPlanBlockKeys = new Set<string>();
  for (const insertion of planInsertAt.values()) {
    for (const blockKey of insertion.sourceClientIds) {
      consumedPlanBlockKeys.add(blockKey);
    }
  }
  const activePlanInsertIdx =
    latestPlanState.insertion &&
    latestPlanState.insertion.todos.length >= 2 &&
    planInsertAt.has(latestPlanState.latestInsertionIndex)
      ? latestPlanState.latestInsertionIndex
      : -1;
  let latestPlanUserBoundaryIdx = -1;
  for (let i = planSourceMessages.length - 1; i >= 0; i -= 1) {
    if (isPlanUserBoundary(planSourceMessages[i])) {
      latestPlanUserBoundaryIdx = i;
      break;
    }
  }
  const suppressedPlanToolUseIds = new Set<string>();
  let suppressNextUnkeyedToolResult = false;

  for (let evIdx = 0; evIdx < flat.length; evIdx += 1) {
    const ev = flat[evIdx]!;
    if (ev.kind !== 'tool_result') {
      suppressNextUnkeyedToolResult = false;
    }
    if (ev.kind === 'user') {
      flushGroup({ settle: true });
      lastToolStep = null;
      items.push({
        kind: 'user',
        key: ev.key,
        text: ev.text,
        ...(ev.images ? { images: ev.images } : {}),
        ...(ev.files ? { files: ev.files } : {}),
        ...(ev.automationOrigin ? { automationOrigin: ev.automationOrigin } : {}),
      });
      continue;
    }
    if (ev.kind === 'assistant') {
      flushGroup({ settle: true, closingTimestampMs: ev.timestampMs, closingClock: ev.clock });
      lastToolStep = null;
      items.push({ kind: 'assistant', key: ev.key, text: ev.text });
      continue;
    }
    if (ev.kind === 'error') {
      flushGroup({ settle: true, closingTimestampMs: ev.timestampMs, closingClock: ev.clock });
      lastToolStep = null;
      items.push({ kind: 'error', key: ev.key, text: ev.text });
      continue;
    }
    if (ev.kind === 'ask_user') {
      flushGroup({ settle: true, closingTimestampMs: ev.timestampMs, closingClock: ev.clock });
      lastToolStep = null;
      items.push({
        kind: 'ask_user',
        key: ev.key,
        ...(ev.requestId ? { requestId: ev.requestId } : {}),
        classification: ev.classification,
      });
      continue;
    }
    if (ev.kind === 'plan_review') {
      flushGroup({ settle: true, closingTimestampMs: ev.timestampMs, closingClock: ev.clock });
      lastToolStep = null;
      items.push({
        kind: 'plan_review',
        key: ev.key,
        ...(ev.requestId ? { requestId: ev.requestId } : {}),
        status: ev.status,
        plan: ev.plan,
        ...(ev.planFilePath ? { planFilePath: ev.planFilePath } : {}),
        ...(ev.feedback ? { feedback: ev.feedback } : {}),
      });
      continue;
    }
    if (ev.kind === 'thinking') {
      const group = ensureGroup(ev.key, Boolean(ev.running));
      const clock = ev.clock ?? 'host';
      recordGroupTimestamp(group, ev.timestampMs, clock);
      if (ev.localAtMs !== undefined) {
        recordGroupTimestamp(group, ev.localAtMs, 'local');
      }
      if (ev.finishedAtMs !== undefined) {
        if (ev.timestampMs === undefined && ev.durationMs !== undefined) {
          recordGroupTimestamp(group, ev.finishedAtMs - ev.durationMs, clock);
        }
        recordGroupTimestamp(group, ev.finishedAtMs, clock, true);
      } else if (ev.durationMs !== undefined) {
        if (ev.timestampMs !== undefined) {
          recordGroupTimestamp(group, ev.timestampMs + ev.durationMs, clock, true);
        } else {
          group.fallbackDurationMs = (group.fallbackDurationMs ?? 0) + ev.durationMs;
        }
      }
      const preview = collapseSingleLine(ev.text);
      group.steps.push({
        id: ev.key,
        category: 'thinking',
        verb: ev.running ? 'Thinking' : 'Thought',
        verbKey: ev.running ? 'thinking' : 'thought',
        target: preview,
        monoTarget: false,
        outputText: ev.text,
        running: ev.running,
      });
      continue;
    }
    if (ev.kind === 'tool_use') {
      const insertion = planInsertAt.get(evIdx);
      const isConsumedPlanTool =
        isAgentPlanToolName(ev.toolName) &&
        (Boolean(insertion) ||
          consumedPlanBlockKeys.has(planBlockIdentity(ev)) ||
          (!isSubagentToolMeta(ev.agentMeta) && isRecognizedPlanPayload(ev.toolName, ev.toolInput)));
      if (isConsumedPlanTool) {
        if (ev.step.toolUseId) {
          suppressedPlanToolUseIds.add(ev.step.toolUseId);
        } else {
          suppressNextUnkeyedToolResult = true;
        }
        if (insertion && insertion.todos.length >= 2) {
          // Split the visual activity group around the inline plan card without treating the
          // plan update as completion of earlier in-flight tool calls.
          flushGroup({ settleThinkingOnly: true, trackInActiveTurn: true });
          lastToolStep = null;
          items.push({
            kind: 'agent_plan',
            key: insertion.key,
            todos: insertion.todos,
            source: insertion.source,
            running:
              inTurn &&
              evIdx === activePlanInsertIdx &&
              evIdx > latestPlanUserBoundaryIdx &&
              insertion.sealed !== true,
          });
        }
        continue;
      }
      const group = ensureGroup(ev.key, Boolean(ev.step.running));
      recordGroupTimestamp(group, ev.timestampMs, ev.clock ?? 'host');
      if (ev.localAtMs !== undefined) {
        recordGroupTimestamp(group, ev.localAtMs, 'local');
      }
      group.steps.push(ev.step);
      const entry = { step: ev.step, group };
      if (ev.step.toolUseId) {
        stepByToolUseId.set(ev.step.toolUseId, entry);
      }
      lastToolStep = entry;
      continue;
    }
    if (ev.kind === 'tool_result') {
      if (
        (ev.toolUseId && suppressedPlanToolUseIds.has(ev.toolUseId)) ||
        (!ev.toolUseId && suppressNextUnkeyedToolResult)
      ) {
        suppressNextUnkeyedToolResult = false;
        continue;
      }
      const targetEntry =
        (ev.toolUseId ? stepByToolUseId.get(ev.toolUseId) : undefined) ??
        (lastToolStep && lastToolStep.step.outputText === undefined ? lastToolStep : undefined);
      if (targetEntry) {
        if (currentGroup && targetEntry.group === currentGroup) {
          recordGroupTimestamp(currentGroup, ev.timestampMs, ev.clock ?? 'host', true);
        }
        targetEntry.step.outputText = ev.outputText;
        targetEntry.step.isError = ev.isError;
        targetEntry.step.running = false;
        targetEntry.step.settled = true;
      } else {
        const group = ensureGroup(ev.key, false);
        recordGroupTimestamp(group, ev.timestampMs, ev.clock ?? 'host');
        group.steps.push({
          id: ev.key,
          category: 'other',
          verb: ev.isError ? 'Error' : 'Result',
          verbKey: ev.isError ? 'error' : 'result',
          target: collapseSingleLine(ev.outputText).slice(0, 120),
          monoTarget: true,
          outputText: ev.outputText,
          isError: ev.isError,
          settled: true,
        });
      }
    }
  }

  // If the turn is still running, keep any unsettled tool calls in active-turn activity groups
  // (including groups split before an inline plan card) and the trailing group marked `running`.
  if (inTurn) {
    for (const { item, group } of activeTurnActivityGroups) {
      const unsettled = group.steps.filter(
        (s) => s.category !== 'thinking' && s.outputText === undefined && !s.settled,
      );
      if (unsettled.length > 0) {
        item.running = true;
        delete item.durationMs;
        if (group.local.start !== undefined) {
          item.startedAtMs = group.local.start;
        }
        for (const step of unsettled) {
          step.running = true;
        }
      }
    }
  }
  const trailing = currentGroup as PendingActivityGroup | null;
  if (trailing && inTurn) {
    trailing.running = true;
    const last = trailing.steps[trailing.steps.length - 1];
    if (last && last.category === 'thinking') {
      last.running = true;
      last.verb = 'Thinking';
      last.verbKey = 'thinking';
    }
    const unsettled = trailing.steps.filter(
      (s) => s.category !== 'thinking' && s.outputText === undefined && !s.settled,
    );
    for (const step of unsettled) {
      step.running = true;
    }
  }
  flushGroup();

  return items;
}
