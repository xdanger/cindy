/**
 * Transcript normalization, tool-result pairing, and Amp-style activity grouping.
 *
 * Handles all Cindy agent wire shapes:
 * - Separate SQLite rows (`role: 'thinking' | 'tool_use' | 'tool_result' | 'user' | 'assistant' | 'error'`)
 * - Content-block arrays (`[{ type: 'thinking' | 'tool_use' | 'tool_result' | 'text', ... }]`)
 * - All engines: Claude Code (`Bash/Read/Grep/...`), Codex (`exec/file_change/web_search`),
 *   Pi (`bash/read/edit/write/grep/find/ls`), and ACP (`toolName` display title + `acpKind`).
 */
import {
  normalizeUsageCostMoney,
  type UsageCostMoney,
} from '@cindy/maker-shared/usage-cost-details';
import type { MessageAutomationOriginInfo, RawMessage } from './types';
import { extractMessageAutomationOrigin } from './schedules';
import { readMessageSender, type MessageSender } from '@cindy/maker-shared/message-sender';
import {
  capitalizeFirstLocalized,
  selectPluralCategory,
  translate,
  type MessageKey,
  type SupportedLocale,
} from './i18n/core';
import { parseMessageTimestamp } from './messageOrder';
import { parseTaskMoveDivider, type TaskMoveDivider } from './taskMove';
import {
  isRepeatedIdleGap,
  parseRouteDivider,
  readFallbackDispatchRoute,
  type FallbackDispatchRoute,
  type RouteDivider,
} from './routeDivider';
import {
  historyWorkLinesToActivitySteps,
  isLiveToolCoveredByWorkLines,
  parseHistoryWorkMessage,
  type HistoryWorkSummary,
} from './historyView';
import { projectSlashCommandsInText } from '@cindy/maker-shared/composer-palette';
import { messageContentToPreview } from '@cindy/maker-shared/message-normalize';
import { isContentToolFailureLike, isToolResultFailureLike } from '@cindy/maker-shared/message-presentation';
import { describeToolUse } from '@cindy/maker-shared/tool-use-descriptor';
import {
  answeredAsyncQuestionRequestId,
  classifyAskUserCard,
  normalizeAskQuestionResponder,
  normalizeAskQuestions,
  normalizeAskSkippedKeys,
  placeAnsweredAsyncQuestionsAtReplies,
  type AskUserCardClassification,
  type AsyncQuestionPlacementRole,
} from '@cindy/maker-shared/interaction';
import {
  extractPayloadToolResultFiles,
  extractPayloadToolResultMedia,
  parseToolResultPayload,
} from '@cindy/maker-shared/payload-summary';
import { parseMcpAppHistory, type McpAppHistory } from '@cindy/maker-shared/mcp-apps';
import {
  pluginDisplayName,
  pluginNameKey,
  readPluginCall,
  type PluginCallInput,
  readPluginInfo,
  readPluginInfoRequest,
  type PluginNames,
} from './pluginCalls';
import { startedTaskFromTool, type StartedTask } from './startedTaskReceipt';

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
export const MAX_LIVE_ACTIVITY_STEPS = 3;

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
  | 'error'
  | 'failedAttempt';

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
  failedAttempt: 'thread.activity.verb.failedAttempt',
};

export interface ActivityStep {
  id: string;
  category: ActivityCategory;
  verb: string;
  verbKey?: ActivityVerbKey;
  target: string;
  /** Localized multi-file target count (e.g. Host `fileChange` workLine with >1 files). */
  targetFileCount?: number;
  monoTarget: boolean;
  /** Path of the one file this step read or changed, as the tool received it; the row opens it. */
  filePath?: string;
  /** Every path the step changed, when it changed more than one and so has no single file to open. */
  changedFiles?: readonly string[];
  /**
   * The saved message the step came from, as the computer names it. A step read from a group's
   * details and the line the computer projected for the same call carry the same one.
   */
  sourceKey?: string;
  toolUseId?: string;
  inputText?: string;
  outputText?: string;
  isError?: boolean;
  running?: boolean;
  startedTask?: StartedTask;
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

export function formatActivityTarget(
  step: Pick<ActivityStep, 'target' | 'targetFileCount'>,
  locale: SupportedLocale = 'en',
): string {
  if (typeof step.targetFileCount === 'number' && step.targetFileCount > 0) {
    const key: MessageKey =
      selectPluralCategory(step.targetFileCount, locale) === 'one'
        ? 'thread.activity.fileCountOne'
        : 'thread.activity.fileCountMany';
    const base = translate(locale, key, { count: step.targetFileCount });
    return step.target ? `${base} ${step.target}` : base;
  }
  return step.target;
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

export interface TranscriptToolMedia {
  kind: 'image' | 'video' | 'audio' | 'file';
  url: string;
  name?: string;
}

export interface TranscriptTurnUsage {
  money?: UsageCostMoney;
  isEstimate?: boolean;
  isUserTurnTotal?: boolean;
  aggregated?: boolean;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreateTokens?: number;
  rawDetails?: Record<string, unknown>;
}

export type TranscriptItem =
  | {
      kind: 'user';
      key: string;
      clientId?: string;
      createdAtMs?: number;
      delivery?: string;
      text: string;
      images?: TranscriptUserImage[];
      files?: TranscriptUserFile[];
      automationOrigin?: MessageAutomationOriginInfo;
      /** Set when an agent sent this row, not the person. */
      sender?: MessageSender;
      fallbackRoute?: FallbackDispatchRoute;
    }
  | {
      kind: 'assistant';
      key: string;
      clientId?: string;
      createdAtMs?: number;
      text: string;
      isLive?: boolean;
      /**
       * Identity of the reply for what a viewer enters in its components. A live row and the
       * row it is saved as share it, though their `key` differs; absent while a live reply's
       * message id is not known yet.
       */
      stateKey?: string;
      usage?: TranscriptTurnUsage;
      /**
       * This reply draws something the steps before it produced, so that output was dropped from
       * their strip. Hiding the reply would hide the only copy.
       */
      carriesToolMedia?: boolean;
      failedAttempt?: boolean;
      turnCompleted?: boolean;
    }
  | { kind: 'error'; key: string; text: string }
  | { kind: 'task_move'; key: string; divider: TaskMoveDivider }
  | {
      kind: 'route_divider';
      key: string;
      clientId?: string;
      collapsedClientIds?: readonly string[];
      divider: RouteDivider;
    }
  | {
      kind: 'mcp_app';
      key: string;
      clientId?: string;
      app: McpAppHistory;
    }
  | {
      kind: 'ask_user';
      key: string;
      requestId?: string;
      answerClientId?: string;
      answerText?: string;
      images?: TranscriptUserImage[];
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
      kind: 'activity';
      key: string;
      steps: ActivityStep[];
      media?: TranscriptToolMedia[];
      running: boolean;
      startedAtMs?: number;
      durationMs?: number;
      deferredWork?: {
        key: string;
        summary: HistoryWorkSummary;
        pluginNames?: PluginNames;
      };
    };

export interface LiveStreamingTool {
  name: string;
  input?: unknown;
  acpKind?: string;
  mcpToolName?: string;
  detail?: string;
  toolUseId?: string;
  /** Host metadata of the event; marks calls made inside a subagent. */
  agentMeta?: Record<string, unknown> | null;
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
 * The latest `maxLive` steps. When none of them is executing but an older step still is (a slow call
 * among parallel ones), the most recent such step takes the oldest row, so the preview never shows
 * only finished work while something is running.
 */
function pickLivePreviewSteps(steps: readonly ActivityStep[], maxLive: number): readonly ActivityStep[] {
  const tail = steps.slice(-maxLive);
  if (steps.length <= maxLive || maxLive < 2 || tail.some((step) => step.running)) return tail;
  const hiddenRunning = steps
    .slice(0, -maxLive)
    .reverse()
    .find((step) => step.running);
  return hiddenRunning ? [hiddenRunning, ...tail.slice(1)] : tail;
}

/**
 * Resolves what an activity group displays in both running and completed states:
 * - Running + collapsed: rolling live preview of the latest `maxLiveSteps` steps (never hides live progress).
 *   If none of those is executing but an older step is, that step takes the oldest row.
 * - Running + expanded: all steps (only toggleable when total steps exceed `maxLiveSteps`).
 * - Completed + collapsed: empty list (header summary only).
 * - Completed + expanded: all steps.
 */
export function resolveActivityGroupView(opts: {
  steps: readonly ActivityStep[];
  running: boolean;
  expanded: boolean;
  maxLiveSteps?: number;
  hasDeferredWork?: boolean;
}): ActivityGroupView {
  const maxLive = Math.max(1, opts.maxLiveSteps ?? MAX_LIVE_ACTIVITY_STEPS);
  const canToggle = Boolean(opts.hasDeferredWork) || !opts.running || opts.steps.length > maxLive;
  const effectiveExpanded = opts.expanded && canToggle;
  const isLivePreview = opts.running && !effectiveExpanded;
  const visibleSteps = effectiveExpanded
    ? opts.steps
    : isLivePreview
      ? pickLivePreviewSteps(opts.steps, maxLive)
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

export function parseContent(raw: unknown): unknown {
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

/** The line an engine puts in a command's result when the command exits with a failure. */
const COMMAND_EXIT_FAILED = /^Command exited with code [1-9]\d*/m;

/**
 * Whether a result says the call failed, beyond a structured error flag. Only an explicit signal
 * counts: the engine's failure marker, a record that says so, a result that opens with an error,
 * and for a tool whose result is not content (a command, an edit) a failing exit line. An output
 * that merely mentions an error further down is not a failure, and neither is an exit line in a
 * file being read. The decision is the one the computer makes for the lines it projects, on the
 * result as it reads it, so a step reads the same before and after its details are loaded.
 */
function resultSaysFailed(
  result: { outputText: string; resultPreview?: string },
  call?: { step: Pick<ActivityStep, 'category'>; rawToolName?: string; rawInput?: unknown },
): boolean {
  const preview = result.resultPreview ?? result.outputText;
  // A result with no call to go with it is read as a command's would be, as it always was.
  if (!call || call.step.category === 'command') {
    if (COMMAND_EXIT_FAILED.test(result.outputText)) return true;
  }
  return call?.rawToolName
    ? isToolResultFailureLike(describeToolUse(call.rawToolName, call.rawInput), preview)
    : isContentToolFailureLike({ body: '', secondaryBody: preview });
}

/** A result's text for display, and whether the result carries a structured error flag. */
function extractToolOutputText(raw: unknown): { text: string; isError: boolean } {
  const parsed = parseContent(raw);
  if (typeof parsed === 'string') {
    return { text: parsed.trim(), isError: false };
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
      isError,
    };
  }
  const obj = asRecord(parsed);
  if (obj) {
    const isError = obj.isError === true || obj.is_error === true || Boolean(obj.error);
    const candidate = obj.output ?? obj.result ?? obj.content ?? obj.text ?? obj.stdout ?? obj.stderr;
    if (typeof candidate === 'string') {
      return { text: candidate.trim(), isError };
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
  mcpToolName?: string;
}): ActivityStep {
  const rawName = opts.toolName.trim() || 'Tool';
  const lower = rawName.toLowerCase();
  const inp = asRecord(opts.input);
  const acpKind = opts.acpKind?.toLowerCase();

  const pluginCall = readPluginCall(opts.mcpToolName ?? rawName, opts.input);
  if (pluginCall) {
    const args = asRecord(pluginCall.args);
    const argDetail =
      readString(args?.description) ??
      readString(args?.prompt) ??
      readString(args?.query) ??
      readString(args?.title) ??
      readString(args?.url);
    return {
      id: opts.id,
      category: 'other',
      verb: pluginDisplayName(pluginCall),
      target: collapseSingleLine([pluginCall.tool, argDetail].filter(Boolean).join(' · ')),
      monoTarget: false,
      toolUseId: opts.toolUseId,
      inputText: formatJsonOrText(pluginCall.details),
      running: opts.running,
    };
  }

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

  if (
    lower === 'read' ||
    lower === 'read_file' ||
    lower === 'view_file' ||
    lower === 'ls' ||
    lower === 'list_dir' ||
    lower === 'webfetch' ||
    lower === 'web_fetch' ||
    acpKind === 'read' ||
    acpKind === 'fetch'
  ) {
    const url = readString(inp?.url) ?? readString(inp?.Url);
    const isFetch = lower.includes('fetch') || acpKind === 'fetch';
    const isList = lower === 'ls' || lower === 'list_dir';
    const target = isFetch
      ? url ?? rawName
      : filePath
        ? basenameOf(filePath)
        : rawName;

    return {
      id: opts.id,
      category: 'read',
      verb: isFetch ? 'Fetched' : isList ? 'Listed' : 'Read',
      verbKey: isFetch ? 'fetched' : isList ? 'listed' : 'read',
      target: collapseSingleLine(target),
      monoTarget: false,
      filePath: !isFetch && !isList && filePath ? filePath : undefined,
      toolUseId: opts.toolUseId,
      inputText: filePath ?? url ?? formatJsonOrText(inp),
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
    let changedPath = filePath;
    let changedFiles: string[] | undefined;
    let removed = acpKind === 'delete';
    if (!target && Array.isArray(inp?.changes) && inp.changes.length > 0) {
      const first = asRecord(inp.changes[0]);
      const firstPath = readString(first?.path);
      if (firstPath) {
        target = inp.changes.length > 1
          ? `${basenameOf(firstPath)} (+${inp.changes.length - 1})`
          : basenameOf(firstPath);
        // Read the change the way Desktop does: a moved file now lives at its destination, a
        // deleted one is gone, and several changes have no single file to open.
        const described = describeToolUse('file_change', inp);
        const only =
          described.kind === 'fileChange' && described.changes.length === 1 ? described.changes[0] : undefined;
        changedPath = only ? (only.movePath ?? only.path) : null;
        removed ||= only?.action === 'delete';
        if (described.kind === 'fileChange' && !only) {
          changedFiles = described.changes
            .filter((change) => change.action !== 'delete')
            .map((change) => change.movePath ?? change.path)
            .filter(Boolean);
        }
      }
    }
    return {
      id: opts.id,
      category: 'edit',
      verb: isWrite ? 'Wrote' : 'Edited',
      verbKey: isWrite ? 'wrote' : 'edited',
      target: collapseSingleLine(target || rawName),
      monoTarget: false,
      // A deleted file has nothing left to open.
      filePath: !removed && changedPath ? changedPath : undefined,
      ...(changedFiles?.length ? { changedFiles } : {}),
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
  deferredSummary?: Pick<HistoryWorkSummary, 'toolCount' | 'messageCount'> | null,
): string {
  if (!running) {
    if (steps.length === 0 && deferredSummary) {
      if (deferredSummary.toolCount > 0) {
        const key =
          selectPluralCategory(deferredSummary.toolCount, locale) === 'one'
            ? 'thread.activity.summary.otherOne'
            : 'thread.activity.summary.otherMany';
        return capitalizeFirstLocalized(
          translate(locale, key, { count: deferredSummary.toolCount }),
          locale,
        );
      }
      return translate(locale, 'thread.activity.summary.thinkingDone');
    }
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
      kind: 'history_work';
      key: string;
      workKey: string;
      summary: HistoryWorkSummary;
      timestampMs?: number;
      clock?: TimestampClock;
      localAtMs?: number;
    }
  | {
      kind: 'user';
      key: string;
      clientId?: string;
      delivery?: string;
      text: string;
      images?: TranscriptUserImage[];
      files?: TranscriptUserFile[];
      automationOrigin?: MessageAutomationOriginInfo;
      /** Set when an agent sent this row, not the person. */
      sender?: MessageSender;
      fallbackRoute?: FallbackDispatchRoute;
      timestampMs?: number;
      clock?: TimestampClock;
    }
  | {
      kind: 'assistant';
      key: string;
      clientId?: string;
      text: string;
      isLive?: boolean;
      stateKey?: string;
      usage?: TranscriptTurnUsage;
      turnCompleted?: boolean;
      failedAttempt?: boolean;
      timestampMs?: number;
      clock?: TimestampClock;
    }
  | { kind: 'error'; key: string; text: string; timestampMs?: number; clock?: TimestampClock }
  | {
      kind: 'mcp_app';
      key: string;
      clientId?: string;
      app: McpAppHistory;
      timestampMs?: number;
      clock?: TimestampClock;
    }
  | { kind: 'task_move'; key: string; divider: TaskMoveDivider; timestampMs?: number; clock?: TimestampClock }
  | {
      kind: 'route_divider';
      key: string;
      clientId?: string;
      divider: RouteDivider;
      timestampMs?: number;
      clock?: TimestampClock;
    }
  | { kind: 'answer_reply'; key: string; timestampMs?: number; clock?: TimestampClock }
  | {
      kind: 'ask_user';
      key: string;
      requestId?: string;
      answerClientId?: string;
      answerText?: string;
      images?: TranscriptUserImage[];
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
      /** The saved message the thought came from, as the computer names it. */
      sourceKey?: string;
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
      rawToolName?: string;
      mcpToolName?: string;
      /** What the tool was called with: how its result reads depends on what it was asked. */
      rawInput?: unknown;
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
      rawResult?: unknown;
      /** The result as the computer reads it when it decides whether the call failed. */
      resultPreview?: string;
      timestampMs?: number;
      clock?: TimestampClock;
    };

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

function isCodingOrShellTool(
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
    const p = parsed.searchParams.get('path');
    if (!p) return null;
    return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) ? p : null;
  } catch {
    return null;
  }
}

function extractInlineBase64Image(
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
  const size =
    typeof obj.size === 'number' && Number.isFinite(obj.size) && obj.size > 0
      ? obj.size
      : undefined;
  const sha256 = readString(obj.sha256) ?? undefined;
  return {
    url: `data:${normalizedMime};base64,${rawBase64}`,
    name,
    mimeType: normalizedMime,
    ...(size !== undefined ? { size } : {}),
    ...(sha256 ? { sha256 } : {}),
  };
}

export function extractToolResultMedia(
  raw: unknown,
  opts?: { allowLegacyTextFiles?: boolean },
): TranscriptToolMedia[] {
  const allowLegacyTextFiles = opts?.allowLegacyTextFiles !== false;
  const out: TranscriptToolMedia[] = [];
  const seenUrls = new Set<string>();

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

  const inspectText = (text: string) => {
    if (!text) return;
    for (const entry of extractPayloadToolResultMedia(text)) {
      push({
        kind: entry.kind,
        url: entry.url,
        ...(entry.title ? { name: entry.title } : {}),
      });
    }
    const parsed = parseToolResultPayload(text);
    if (parsed?._xdt_render_image === false) return;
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
    // Preserve intentional legacy tool-file deliveries (`Saved [report](xdt-file://...)`,
    // `Saved xdt-file://...`, or JSON fields like `{ file: 'xdt-file://...' }`) for non-coding
    // tools while skipping shell, file-read, and diff outputs.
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

  const inspect = (candidate: unknown, depth: number) => {
    if (depth > 3 || candidate == null) return;
    if (typeof candidate === 'string') {
      inspectText(candidate);
      return;
    }
    if (Array.isArray(candidate)) {
      for (const item of candidate) {
        inspect(item, depth + 1);
      }
      return;
    }
    const obj = asRecord(candidate);
    if (!obj) return;
    if (obj._xdt_render_image === false) return;
    const isGhostEnvelope = obj.ok === true && asRecord(obj.result) !== null;
    const hasStructuredKey = isGhostEnvelope || STRUCTURED_TOOL_MEDIA_KEYS.some((key) => key in obj);
    if (hasStructuredKey || allowLegacyTextFiles) {
      try {
        inspectText(JSON.stringify(obj));
      } catch {
        // Ignore unserializable objects.
      }
      if (isGhostEnvelope) {
        // `parseToolResultPayload` already projected `obj.result` with `xdt_media_inline` / `_xdt_render_image` semantics.
        return;
      }
    }
    for (const nestedKey of ['content', 'output', 'result', 'text']) {
      const nested = obj[nestedKey];
      if (nested !== undefined && nested !== candidate) {
        inspect(nested, depth + 1);
      }
    }
  };

  inspect(raw, 0);
  return out;
}

function parseTranscriptUserImages(raw: unknown): TranscriptUserImage[] {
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

function readNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function extractTurnUsage(agentMeta: unknown): TranscriptTurnUsage | undefined {
  const meta = asRecord(agentMeta);
  if (!meta) return undefined;
  const userTurnMoney =
    normalizeUsageCostMoney(meta.userTurnCost) ??
    (typeof meta.userTurnCostUsd === 'number' &&
    Number.isFinite(meta.userTurnCostUsd) &&
    meta.userTurnCostUsd > 0
      ? {
          amount: meta.userTurnCostUsd,
          currency: 'USD' as const,
          approximate: meta.userTurnCostIsEstimate === true,
          kind: (meta.userTurnCostIsEstimate === true ? 'value-estimate' : 'actual-cost') as
            | 'value-estimate'
            | 'actual-cost',
        }
      : undefined);
  const turnMoney =
    normalizeUsageCostMoney(meta.turnCost) ??
    (typeof meta.turnCostUsd === 'number' &&
    Number.isFinite(meta.turnCostUsd) &&
    meta.turnCostUsd > 0
      ? {
          amount: meta.turnCostUsd,
          currency: 'USD' as const,
          approximate: meta.turnCostIsEstimate === true,
          kind: (meta.turnCostIsEstimate === true ? 'value-estimate' : 'actual-cost') as
            | 'value-estimate'
            | 'actual-cost',
        }
      : undefined);
  const money = userTurnMoney ?? turnMoney;
  const isUserTurnTotal = userTurnMoney != null;
  const isEstimate = isUserTurnTotal
    ? meta.userTurnCostIsEstimate === true || userTurnMoney?.kind === 'value-estimate'
    : meta.turnCostIsEstimate === true || turnMoney?.kind === 'value-estimate';

  const detailsObj = asRecord(meta.userTurnUsageDetails) ?? asRecord(meta.turnUsageDetails);
  const totalTokens = readNonNegativeInt(detailsObj?.totalTokens);
  const inputTokens = readNonNegativeInt(detailsObj?.inputTokens);
  const outputTokens = readNonNegativeInt(detailsObj?.outputTokens);
  const cacheReadTokens = readNonNegativeInt(detailsObj?.cacheReadTokens);
  const cacheCreateTokens = readNonNegativeInt(detailsObj?.cacheCreateTokens);

  if (!money && (!totalTokens || totalTokens <= 0)) return undefined;
  return {
    ...(money && money.amount > 0 ? { money } : {}),
    ...(isEstimate ? { isEstimate: true } : {}),
    ...(isUserTurnTotal ? { isUserTurnTotal: true } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheCreateTokens !== undefined ? { cacheCreateTokens } : {}),
    ...(detailsObj ? { rawDetails: detailsObj } : {}),
  };
}

export interface ParsedTurnCostPush {
  sessionId: string;
  clientId: string;
  patch: Record<string, unknown>;
}

/**
 * Parse a `usage:message-turn-cost` remote push payload into an `agentMeta` patch.
 * Projects `turnMoney`, `userTurnMoney`, and `turnUsageDetails` independently so
 * partial updates (e.g. token-only or cumulative user-turn money on an unpriced tail)
 * match Desktop's `turnCostPayload.ts` contract.
 */
export function buildTurnCostAgentMetaPatch(payload: unknown): ParsedTurnCostPush | null {
  const record = asRecord(payload);
  if (!record) return null;
  const sessionId = readString(record.sessionId);
  const clientId = readString(record.clientId);
  if (!sessionId || !clientId) return null;

  const patch: Record<string, unknown> = {};
  const turnUsageDetails = asRecord(record.turnUsageDetails);
  if (turnUsageDetails) {
    patch.turnUsageDetails = turnUsageDetails;
  }

  const userTurnMoney = normalizeUsageCostMoney(record.userTurnMoney);
  const userTurnCostUsd =
    typeof record.userTurnCostUsd === 'number' && Number.isFinite(record.userTurnCostUsd)
      ? record.userTurnCostUsd
      : null;
  const userTurnCostIsEstimate = record.userTurnCostIsEstimate === true;
  if (userTurnMoney && userTurnMoney.amount > 0) {
    patch.userTurnCost = userTurnMoney;
    if (userTurnMoney.currency === 'USD') {
      patch.userTurnCostUsd = userTurnMoney.amount;
    }
    patch.userTurnCostIsEstimate =
      userTurnCostIsEstimate || userTurnMoney.kind === 'value-estimate';
  } else if (userTurnCostUsd !== null && userTurnCostUsd > 0) {
    patch.userTurnCostUsd = userTurnCostUsd;
    patch.userTurnCostIsEstimate = userTurnCostIsEstimate;
  }

  const turnMoney = normalizeUsageCostMoney(record.turnMoney);
  const turnCostUsd =
    typeof record.turnCostUsd === 'number' && Number.isFinite(record.turnCostUsd)
      ? record.turnCostUsd
      : null;
  const turnCostIsEstimate = record.turnCostIsEstimate === true;
  if (turnMoney && turnMoney.amount > 0) {
    patch.turnCost = turnMoney;
    if (turnMoney.currency === 'USD') {
      patch.turnCostUsd = turnMoney.amount;
    }
    patch.turnCostIsEstimate = turnCostIsEstimate || turnMoney.kind === 'value-estimate';
  } else if (turnCostUsd !== null && turnCostUsd > 0) {
    patch.turnCostUsd = turnCostUsd;
    patch.turnCostIsEstimate = turnCostIsEstimate;
  }

  if (Object.keys(patch).length === 0) return null;
  return { sessionId, clientId, patch };
}

/**
 * Return a new message array with `patch` merged into `agentMeta` for the matching `clientId`,
 * or `null` when no loaded message matches.
 */
export function applyTurnCostPatchToMessages(
  messages: readonly RawMessage[],
  clientId: string,
  patch: Record<string, unknown>,
): RawMessage[] | null {
  let changed = false;
  const next = messages.map((msg) => {
    if (msg.clientId !== clientId) return msg;
    changed = true;
    const prevMeta = asRecord(msg.agentMeta);
    return {
      ...msg,
      agentMeta: {
        ...(prevMeta ?? {}),
        ...patch,
      },
    };
  });
  return changed ? next : null;
}

function isUserTurnBoundaryMessage(msg: RawMessage): boolean {
  if (msg.role !== 'user') return false;
  const meta = asRecord(msg.agentMeta);
  if (readString(meta?.delivery) === 'steer') return false;
  if (readString(meta?.systemCardType) === 'auto-resume') return false;
  return true;
}

function aggregateRoundTurnUsage(
  segments: readonly TranscriptTurnUsage[],
  latest: TranscriptTurnUsage,
): TranscriptTurnUsage {
  if (segments.length <= 1) return latest;
  let totalTokens = 0;
  let hasTotal = false;
  let inputTokens = 0;
  let hasInput = false;
  let outputTokens = 0;
  let hasOutput = false;
  let cacheReadTokens = 0;
  let hasCacheRead = false;
  let cacheCreateTokens = 0;
  let hasCacheCreate = false;

  for (const seg of segments) {
    if (seg.totalTokens !== undefined) {
      totalTokens += seg.totalTokens;
      hasTotal = true;
    }
    if (seg.inputTokens !== undefined) {
      inputTokens += seg.inputTokens;
      hasInput = true;
    }
    if (seg.outputTokens !== undefined) {
      outputTokens += seg.outputTokens;
      hasOutput = true;
    }
    if (seg.cacheReadTokens !== undefined) {
      cacheReadTokens += seg.cacheReadTokens;
      hasCacheRead = true;
    }
    if (seg.cacheCreateTokens !== undefined) {
      cacheCreateTokens += seg.cacheCreateTokens;
      hasCacheCreate = true;
    }
  }

  return {
    ...latest,
    aggregated: true,
    ...(hasTotal ? { totalTokens } : {}),
    ...(hasInput ? { inputTokens } : {}),
    ...(hasOutput ? { outputTokens } : {}),
    ...(hasCacheRead ? { cacheReadTokens } : {}),
    ...(hasCacheCreate ? { cacheCreateTokens } : {}),
  };
}

function placeAnsweredQuestionsAtReplies(messages: readonly RawMessage[]): {
  ordered: readonly RawMessage[];
  pairedReplies: ReadonlySet<RawMessage>;
  replyClientIdByRequestId: ReadonlyMap<string, string>;
} {
  const fullyShownRequestIds = new Set<string>();
  const replies: Array<{ msg: RawMessage; requestId: string }> = [];
  const roles = new Map<RawMessage, AsyncQuestionPlacementRole>();
  for (const msg of messages) {
    let role: AsyncQuestionPlacementRole = null;
    if (msg.role === 'ask_user') {
      const content = asRecord(parseContent(msg.content));
      const requestId = readString(content?.requestId);
      if (content?.status === 'answered' && requestId) {
        role = { kind: 'answered-ask', requestId };
        const card = flattenMessage(msg, 0).find((ev) => ev.kind === 'ask_user');
        if (card?.kind === 'ask_user' && card.classification.unansweredCount === 0) {
          fullyShownRequestIds.add(requestId);
        }
      }
    } else if (msg.role === 'user') {
      const requestId = answeredAsyncQuestionRequestId(msg.clientId);
      if (requestId) {
        role = { kind: 'answer-reply', requestId };
        replies.push({ msg, requestId });
      }
    }
    if (role) roles.set(msg, role);
  }
  const pairedReplies = new Set<RawMessage>();
  const replyClientIdByRequestId = new Map<string, string>();
  for (const { msg, requestId } of replies) {
    if (!fullyShownRequestIds.has(requestId)) continue;
    pairedReplies.add(msg);
    if (!replyClientIdByRequestId.has(requestId)) replyClientIdByRequestId.set(requestId, msg.clientId as string);
  }
  const ordered = placeAnsweredAsyncQuestionsAtReplies(
    messages,
    (msg) => roles.get(msg) ?? null,
    (ask, reply) => (reply?.createdAt !== undefined ? { ...ask, createdAt: reply.createdAt } : ask),
  );
  return { ordered, pairedReplies, replyClientIdByRequestId };
}

function flattenMessage(
  msg: RawMessage,
  idx: number,
  pendingInteractionIds?: ReadonlySet<string>,
): FlatEvent[] {
  const deferredWork = parseHistoryWorkMessage(msg);
  if (deferredWork) {
    return [
      {
        kind: 'history_work',
        key: deferredWork.key,
        workKey: deferredWork.key,
        summary: deferredWork.summary,
      },
    ];
  }
  const key = msg.id || msg.clientId || `msg-${idx}`;
  const role = msg.role;
  const taskMoveDivider = role === 'assistant' ? parseTaskMoveDivider(msg.agentMeta) : null;
  if (taskMoveDivider) return [{ kind: 'task_move', key, divider: taskMoveDivider }];
  const parsed = parseContent(msg.content);
  const routeDivider = parseRouteDivider(role, parsed, msg.agentMeta, msg.agentKind);
  if (routeDivider) return [{ kind: 'route_divider', key, divider: routeDivider }];
  const msgToolUseId = readString(msg.toolUseId) ?? undefined;

  if (role === 'user') {
    const automationOrigin = extractMessageAutomationOrigin(msg.agentMeta);
    const sender = readMessageSender(parsed, msg.agentMeta);
    const fallbackRoute = readFallbackDispatchRoute(msg.agentMeta);
    const originField = {
      ...(automationOrigin ? { automationOrigin } : {}),
      ...(sender ? { sender } : {}),
      ...(fallbackRoute ? { fallbackRoute } : {}),
    };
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
          const inlineImg = extractInlineBase64Image(obj, images.length);
          if (inlineImg) {
            images.push(inlineImg);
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
    // A structured row without readable text is a redacted or omitted-display placeholder; the
    // desktop app hides those too, so never fall back to dumping the record as JSON.
    const text =
      typeof parsed === 'string'
        ? parsed.trim()
        : obj
          ? readString(obj.thinking) ?? readString(obj.text) ?? ''
          : formatJsonOrText(parsed) ?? '';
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
        ...(msg.clientId ? { sourceKey: msg.clientId } : {}),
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
    const mcpToolName = readString(obj?.mcpToolName) ?? undefined;
    const input = obj ? (obj.input ?? obj.arguments ?? obj.args ?? null) : null;
    return [
      {
        kind: 'tool_use',
        key,
        step: {
          ...describeToolCall({ id: key, toolName, input, acpKind, toolUseId, mcpToolName }),
          ...(msg.clientId ? { sourceKey: msg.clientId } : {}),
        },
        rawToolName: toolName,
        rawInput: input,
        ...(mcpToolName ? { mcpToolName } : {}),
      },
    ];
  }

  if (role === 'tool_result') {
    const obj = asRecord(parsed);
    const toolUseId = msgToolUseId ?? readString(obj?.toolUseId) ?? readString(obj?.tool_use_id) ?? undefined;
    const { text, isError } = extractToolOutputText(parsed);
    return [
      {
        kind: 'tool_result',
        key,
        toolUseId,
        outputText: text,
        isError,
        rawResult: parsed,
        resultPreview: messageContentToPreview(msg.content),
      },
    ];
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
    const images =
      rawStatus === 'answered' && classification.unansweredCount === 0 ? parseTranscriptUserImages(obj.images) : [];
    return [
      {
        kind: 'ask_user',
        key,
        ...(requestId ? { requestId } : {}),
        ...(images.length > 0 ? { images } : {}),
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

  if (role === 'assistant' && asRecord(msg.agentMeta)?.mcpApp === true) {
    const app = parseMcpAppHistory(parsed);
    if (app) return [{ kind: 'mcp_app', key, app }];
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
        events.push({
          kind: 'tool_use',
          key: bKey,
          step: describeToolCall({ id: bKey, toolName, input: obj.input ?? null, acpKind, toolUseId }),
          rawToolName: toolName,
          rawInput: obj.input ?? null,
        });
      } else if (obj.type === 'tool_result') {
        const toolUseId = readString(obj.tool_use_id) ?? readString(obj.toolUseId) ?? undefined;
        const { text, isError } = extractToolOutputText(obj);
        events.push({
          kind: 'tool_result',
          key: bKey,
          toolUseId,
          outputText: text,
          isError,
          rawResult: obj,
          resultPreview: messageContentToPreview(obj),
        });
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
      return [
        {
          kind: 'tool_use',
          key,
          step: describeToolCall({ id: key, toolName, input: obj.input ?? null, acpKind, toolUseId }),
          rawToolName: toolName,
          rawInput: obj.input ?? null,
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

function collectPluginNames(
  flat: readonly FlatEvent[],
  known?: PluginNames,
  onCall?: (ev: Extract<FlatEvent, { kind: 'tool_use' }>, call: PluginCallInput, names: PluginNames) => void,
  onHistoryWork?: (ev: Extract<FlatEvent, { kind: 'history_work' }>, names: PluginNames) => void,
  firstNames?: Map<string, string>,
): Map<string, string> {
  const requests = new Map<string, PluginCallInput>();
  const names = new Map<string, string>(known);
  let previous: FlatEvent | undefined;
  for (const ev of flat) {
    const before = previous;
    previous = ev;
    if (ev.kind === 'history_work') {
      onHistoryWork?.(ev, names);
    } else if (ev.kind === 'tool_use') {
      const toolName = ev.mcpToolName ?? ev.rawToolName;
      if (!toolName) continue;
      const request = readPluginInfoRequest(toolName, ev.rawInput);
      if (request && ev.step.toolUseId) requests.set(ev.step.toolUseId, request);
      const call = onCall ? readPluginCall(toolName, ev.rawInput) : null;
      if (call) onCall!(ev, call, names);
    } else if (ev.kind === 'tool_result') {
      const request = ev.toolUseId
        ? requests.get(ev.toolUseId)
        : before?.kind === 'tool_use' && (before.mcpToolName ?? before.rawToolName)
          ? readPluginInfoRequest((before.mcpToolName ?? before.rawToolName)!, before.rawInput)
          : null;
      if (!request) continue;
      const info =
        readPluginInfo(ev.rawResult, request.id) ??
        (ev.resultPreview ? readPluginInfo(ev.resultPreview, request.id) : undefined);
      if (!info) continue;
      const keys = [pluginNameKey(request), ...(info.namespace !== undefined ? [pluginNameKey(info)] : [])];
      for (const key of keys) {
        names.set(key, info.name);
        if (!firstNames?.has(key)) firstNames?.set(key, info.name);
      }
    }
  }
  return names;
}

function isSavedPluginCall(ev: Extract<FlatEvent, { kind: 'tool_use' }>): boolean {
  return readPluginCall(ev.mcpToolName ?? ev.rawToolName ?? '', ev.rawInput) !== null;
}

function adoptLivePluginCall(
  persisted: Extract<FlatEvent, { kind: 'tool_use' }>,
  live: ActivityStep,
  tool: LiveStreamingTool,
  input: unknown,
  liveUpdated = false,
): void {
  const liveName = tool.mcpToolName ?? tool.name;
  const liveInfo = readPluginInfoRequest(liveName, input);
  if (liveInfo) {
    const savedInfo = readPluginInfoRequest(persisted.mcpToolName ?? persisted.rawToolName ?? '', persisted.rawInput);
    if (!savedInfo || (liveUpdated && pluginNameKey(savedInfo) !== pluginNameKey(liveInfo))) {
      persisted.rawInput = input;
      if (tool.mcpToolName) persisted.mcpToolName = tool.mcpToolName;
    }
    return;
  }
  const liveCall = readPluginCall(liveName, input);
  if (!liveCall) return;
  const saved = readPluginCall(persisted.mcpToolName ?? persisted.rawToolName ?? '', persisted.rawInput);
  const corrected =
    liveUpdated &&
    saved &&
    (saved.id !== liveCall.id ||
      saved.namespace !== liveCall.namespace ||
      saved.tool !== liveCall.tool ||
      JSON.stringify(saved.details) !== JSON.stringify(liveCall.details));
  if (saved?.tool && !corrected) return;
  persisted.rawInput = input;
  if (tool.mcpToolName) persisted.mcpToolName = tool.mcpToolName;
  const step = persisted.step;
  step.category = live.category;
  step.verb = live.verb;
  delete step.verbKey;
  step.target = live.target;
  step.monoTarget = live.monoTarget;
  step.inputText = live.inputText;
  delete step.filePath;
}

function applyPluginNames(
  flat: readonly FlatEvent[],
  finalNames: PluginNames,
  known?: PluginNames,
): Map<string, PluginNames> {
  const byWork = new Map<string, PluginNames>();
  if (finalNames.size === 0) return byWork;
  const firstNames = new Map<string, string>(known);
  collectPluginNames(flat, known, undefined, undefined, firstNames);
  collectPluginNames(
    flat,
    known,
    (ev, call, namesSoFar) => {
      const key = pluginNameKey(call);
      ev.step.verb = namesSoFar.get(key) ?? firstNames.get(key) ?? ev.step.verb;
    },
    (ev, namesSoFar) => {
      byWork.set(ev.workKey, new Map([...firstNames, ...namesSoFar]));
    },
  );
  return byWork;
}

/**
 * Converts persisted messages + live streaming state into grouped Amp-style transcript items.
 */
export interface BuildTranscriptOptions {
  pendingInteractionIds?: ReadonlySet<string>;
  pluginNames?: PluginNames;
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

  let hasUserTurnBoundary = false;
  let roundUsageSegments: TranscriptTurnUsage[] = [];

  const { ordered, pairedReplies, replyClientIdByRequestId } = placeAnsweredQuestionsAtReplies(messages);
  const replyTextByRequestId = new Map<string, string>();
  ordered.forEach((msg, idx) => {
    const ts = parseMessageTimestamp(msg.createdAt) ?? undefined;
    const msgClientId =
      typeof msg.clientId === 'string' && msg.clientId.trim() ? msg.clientId.trim() : undefined;
    if (isUserTurnBoundaryMessage(msg)) {
      hasUserTurnBoundary = true;
      roundUsageSegments = [];
    }
    const rawMsgUsage = msg.role === 'assistant' ? extractTurnUsage(msg.agentMeta) : undefined;
    let effectiveMsgUsage = rawMsgUsage;
    if (rawMsgUsage) {
      roundUsageSegments.push(rawMsgUsage);
      if (hasUserTurnBoundary && roundUsageSegments.length > 1) {
        effectiveMsgUsage = aggregateRoundTurnUsage(roundUsageSegments, rawMsgUsage);
      }
    }
    const pairedReplyRequestId = pairedReplies.has(msg) ? answeredAsyncQuestionRequestId(msg.clientId) : null;
    let events: FlatEvent[];
    if (pairedReplyRequestId) {
      const replyText = flattenMessage(msg, idx).find((ev) => ev.kind === 'user')?.text;
      if (replyText && !replyTextByRequestId.has(pairedReplyRequestId)) {
        replyTextByRequestId.set(pairedReplyRequestId, replyText);
      }
      events = [{ kind: 'answer_reply', key: msg.id || msg.clientId || `msg-${idx}` }];
    } else {
      events = flattenMessage(msg, idx, options?.pendingInteractionIds);
    }
    let lastAssistantEvent: Extract<FlatEvent, { kind: 'assistant' }> | null = null;
    const failedAttempt = msg.role === 'assistant' && Boolean(asRecord(msg.agentMeta)?.failedSamplingAttempt);
    for (const ev of events) {
      if (ts !== undefined) {
        ev.timestampMs = ts;
        ev.clock = 'host';
      } else if (ev.kind === 'thinking' && ev.finishedAtMs !== undefined) {
        ev.clock = 'host';
      }
      if (ev.kind === 'ask_user') {
        const answerClientId = ev.requestId ? replyClientIdByRequestId.get(ev.requestId) : undefined;
        if (answerClientId) ev.answerClientId = answerClientId;
        const answerText = ev.requestId ? replyTextByRequestId.get(ev.requestId) : undefined;
        if (answerText) ev.answerText = answerText;
      } else if (ev.kind === 'user' || ev.kind === 'answer_reply') {
        if (ev.kind === 'user') {
          if (msgClientId) ev.clientId = msgClientId;
          const delivery = readString(asRecord(msg.agentMeta)?.delivery) ?? undefined;
          if (delivery) ev.delivery = delivery;
        }
        persistedToolByIdSinceUser.clear();
        persistedToolsBySigSinceUser.clear();
        persistedThinkingByIdSinceUser.clear();
      } else if (ev.kind === 'mcp_app' || ev.kind === 'route_divider') {
        if (msgClientId) ev.clientId = msgClientId;
      } else if (ev.kind === 'assistant') {
        if (msgClientId) ev.clientId = msgClientId;
        if (failedAttempt) ev.failedAttempt = true;
        // The device announces a live reply by the client id it will save it under, so that id
        // comes first; the row key prefers the database id. A message's first text block takes
        // the bare id, which is what its live row used; later blocks keep their block suffix.
        const messageId = msgClientId ?? (typeof msg.id === 'string' && msg.id ? msg.id : undefined);
        if (messageId) {
          ev.stateKey = lastAssistantEvent ? `${messageId}:${ev.key}` : messageId;
        }
        lastAssistantEvent = ev;
        if (typeof msg.id === 'string' && msg.id) persistedAssistantById.set(msg.id, ev);
        if (typeof msg.clientId === 'string' && msg.clientId) persistedAssistantById.set(msg.clientId, ev);
      } else if (ev.kind === 'tool_use') {
        if (ev.step.toolUseId) {
          persistedToolByIdSinceUser.set(ev.step.toolUseId, ev);
        }
        const sig = toolSignature(ev.step);
        const list = persistedToolsBySigSinceUser.get(sig);
        if (list) list.push(ev);
        else persistedToolsBySigSinceUser.set(sig, [ev]);
      } else if (ev.kind === 'thinking') {
        if (typeof msg.id === 'string' && msg.id) persistedThinkingByIdSinceUser.set(msg.id, ev);
        if (typeof msg.clientId === 'string' && msg.clientId) persistedThinkingByIdSinceUser.set(msg.clientId, ev);
      }
    }
    if (lastAssistantEvent && effectiveMsgUsage) {
      lastAssistantEvent.usage = effectiveMsgUsage;
    }
    if (lastAssistantEvent && asRecord(msg.agentMeta)?.turnCompleted === true) {
      lastAssistantEvent.turnCompleted = true;
    }
    flat.push(...events);
  });

  const mergeToolClassification = (
    persisted: ActivityStep,
    live: ActivityStep,
    liveUpdated = false,
  ) => {
    const canAdoptLiveInput =
      liveUpdated || !persisted.inputText;
    // Desktop's persisted tool_use rows omit `acpKind`, so an ACP tool titled e.g. `Edit main.ts`
    // can deserialize as generic `other`. Preserve the live event's richer classification without
    // overwriting newer persisted ACP input patches (`acpInputPatch`) with an older initial live event.
    if (persisted.category === 'other' && live.category !== 'other') {
      persisted.category = live.category;
      persisted.verb = live.verb;
      persisted.verbKey = live.verbKey;
      persisted.monoTarget = live.monoTarget;
      if (canAdoptLiveInput || persisted.inputText === live.inputText) {
        persisted.target = live.target;
        persisted.filePath = live.filePath;
      } else if (live.filePath && persisted.inputText?.includes(JSON.stringify(live.filePath))) {
        // The saved row shows its input as JSON where a live read shows the bare path: the texts
        // differ, yet the saved input still names the same file.
        persisted.filePath = live.filePath;
      }
    }
    if (canAdoptLiveInput && live.inputText && live.inputText !== persisted.inputText) {
      persisted.inputText = live.inputText;
      if (live.target && live.category === persisted.category) {
        persisted.target = live.target;
        persisted.filePath = live.filePath;
      }
    }
  };

  const reconcileLiveTool = (
    step: ActivityStep,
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
      if (!isSavedPluginCall(matched)) mergeToolClassification(matched.step, step, liveUpdated);
      return matched;
    }
    const sig = toolSignature(step);
    const list = persistedToolsBySigSinceUser.get(sig);
    const matched = list && list.length > 0 ? list.shift()! : null;
    if (matched && !isSavedPluginCall(matched)) {
      mergeToolClassification(matched.step, step, liveUpdated);
    }
    return matched;
  };

  const lastFlatEvent = flat[flat.length - 1];
  const trailingFoldedLiveWork =
    inTurn &&
    lastFlatEvent?.kind === 'history_work' &&
    lastFlatEvent.summary.isStreaming &&
    Array.isArray(lastFlatEvent.summary.lines) &&
    lastFlatEvent.summary.lines.length > 0
      ? lastFlatEvent
      : null;

  if (streaming) {
    if (streaming.timeline && streaming.timeline.length > 0) {
      type ResolvedTimelineSlot =
        | { kind: 'matched_activity'; anchor: Extract<FlatEvent, { kind: 'thinking' | 'tool_use' }> }
        | { kind: 'matched_text'; anchor: Extract<FlatEvent, { kind: 'assistant' }> }
        | { kind: 'insert'; event: FlatEvent };

      const resolvedSlots: ResolvedTimelineSlot[] = [];
      let suppressLiveActivityForFoldedWork = Boolean(trailingFoldedLiveWork);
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
          if (suppressLiveActivityForFoldedWork && trailingFoldedLiveWork) {
            if (atMs !== undefined) {
              trailingFoldedLiveWork.localAtMs =
                trailingFoldedLiveWork.localAtMs === undefined
                  ? atMs
                  : Math.min(trailingFoldedLiveWork.localAtMs, atMs);
            }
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
            mcpToolName: entry.tool.mcpToolName,
          });
          const matchedTool = reconcileLiveTool(step, Boolean(entry.updatedLive));
          if (matchedTool) {
            adoptLivePluginCall(matchedTool, step, entry.tool, parsedInput, Boolean(entry.updatedLive));
            attachLocalAtMs(matchedTool, atMs);
            resolvedSlots.push({ kind: 'matched_activity', anchor: matchedTool });
            continue;
          }
          if (
            suppressLiveActivityForFoldedWork &&
            trailingFoldedLiveWork &&
            isLiveToolCoveredByWorkLines(entry.tool.name, step.target, trailingFoldedLiveWork.summary)
          ) {
            if (atMs !== undefined) {
              trailingFoldedLiveWork.localAtMs =
                trailingFoldedLiveWork.localAtMs === undefined
                  ? atMs
                  : Math.min(trailingFoldedLiveWork.localAtMs, atMs);
            }
            continue;
          }
          resolvedSlots.push({
            kind: 'insert',
            event: {
              kind: 'tool_use',
              key: entry.key,
              step,
              rawToolName: entry.tool.name,
              rawInput: parsedInput,
              ...(entry.tool.mcpToolName ? { mcpToolName: entry.tool.mcpToolName } : {}),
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
          suppressLiveActivityForFoldedWork = false;
          resolvedSlots.push({
            kind: 'insert',
            event: {
              kind: 'assistant',
              key: entry.key,
              text: entry.text,
              isLive: true,
              ...(entry.persistId ? { stateKey: entry.persistId } : {}),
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
        const anchor = nextAnchors[i];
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
          isLive: true,
          ...(liveTextTs !== undefined ? { timestampMs: liveTextTs, clock: 'local' as const } : {}),
        });
      };

      const pushLiveThinking = () => {
        if (!streaming.thinking.trim()) return;
        if (trailingFoldedLiveWork && !textPrecedesActivity) {
          const ts = nextLiveTs();
          if (ts !== undefined) {
            trailingFoldedLiveWork.localAtMs =
              trailingFoldedLiveWork.localAtMs === undefined
                ? ts
                : Math.min(trailingFoldedLiveWork.localAtMs, ts);
          }
          return;
        }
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
        if (trailingFoldedLiveWork && !textPrecedesActivity) {
          const ts = nextLiveTs();
          if (ts !== undefined) {
            trailingFoldedLiveWork.localAtMs =
              trailingFoldedLiveWork.localAtMs === undefined
                ? ts
                : Math.min(trailingFoldedLiveWork.localAtMs, ts);
          }
          return;
        }
        streaming.tools.forEach((tool, idx) => {
          const parsedInput = tool.input !== undefined ? tool.input : parseContent(tool.detail ?? null);
          const step = describeToolCall({
            id: `live-tool-${idx}`,
            toolName: tool.name,
            input: parsedInput,
            acpKind: tool.acpKind,
            toolUseId: tool.toolUseId,
            running: false,
            mcpToolName: tool.mcpToolName,
          });
          const matched = reconcileLiveTool(step);
          if (matched) {
            adoptLivePluginCall(matched, step, tool, parsedInput);
            attachLocalAtMs(matched, nextLiveTs());
            return;
          }
          const ts = nextLiveTs();
          flat.push({
            kind: 'tool_use',
            key: `live-tool-${idx}`,
            step,
            rawToolName: tool.name,
            rawInput: parsedInput,
            ...(tool.mcpToolName ? { mcpToolName: tool.mcpToolName } : {}),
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

  const pluginNames = collectPluginNames(flat, options?.pluginNames);
  const pluginNamesByWork = applyPluginNames(flat, pluginNames, options?.pluginNames);

  interface ClockRange {
    start?: number;
    end?: number;
    count: number;
    hasEnd: boolean;
  }

  interface PendingActivityGroup {
    key: string;
    steps: ActivityStep[];
    media: TranscriptToolMedia[];
    mediaKeys: Set<string>;
    emittedItem?: Extract<TranscriptItem, { kind: 'activity' }>;
    running: boolean;
    host: ClockRange;
    local: ClockRange;
    fallbackDurationMs?: number;
    deferredWork?: {
      key: string;
      summary: HistoryWorkSummary;
      pluginNames?: PluginNames;
    };
  }

  const items: TranscriptItem[] = [];
  const stepByToolUseId = new Map<
    string,
    {
      step: ActivityStep;
      group: PendingActivityGroup;
      rawToolName?: string;
      mcpToolName?: string;
      rawInput?: unknown;
    }
  >();
  let currentGroup: PendingActivityGroup | null = null;
  let lastToolStep: {
    step: ActivityStep;
    group: PendingActivityGroup;
    rawToolName?: string;
    mcpToolName?: string;
    rawInput?: unknown;
  } | null = null;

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
    closingTimestampMs?: number;
    closingClock?: TimestampClock;
  }) => {
    if (currentGroup && (currentGroup.steps.length > 0 || currentGroup.deferredWork)) {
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
      const activityItem: Extract<TranscriptItem, { kind: 'activity' }> = {
        kind: 'activity',
        key: currentGroup.key,
        steps: currentGroup.steps,
        ...(currentGroup.media.length > 0 ? { media: currentGroup.media } : {}),
        running: currentGroup.running,
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(currentGroup.deferredWork ? { deferredWork: currentGroup.deferredWork } : {}),
      };
      currentGroup.emittedItem = activityItem;
      items.push(activityItem);
    }
    currentGroup = null;
  };

  const ensureGroup = (key: string, running = false): PendingActivityGroup => {
    if (!currentGroup) {
      currentGroup = {
        key: `act-${key}`,
        steps: [],
        media: [],
        mediaKeys: new Set(),
        running,
        host: { count: 0, hasEnd: false },
        local: { count: 0, hasEnd: false },
      };
    } else if (running) {
      currentGroup.running = true;
    }
    return currentGroup;
  };

  const appendGroupMedia = (group: PendingActivityGroup, media?: readonly TranscriptToolMedia[]) => {
    if (!media || media.length === 0) return;
    for (const item of media) {
      const dedupeKey = `${item.kind}:${item.url}`;
      if (group.mediaKeys.has(dedupeKey)) continue;
      group.mediaKeys.add(dedupeKey);
      group.media.push(item);
    }
    if (group.emittedItem && group.media.length > 0 && !group.emittedItem.media) {
      group.emittedItem.media = group.media;
    }
  };

  for (const ev of flat) {
    if (ev.kind === 'history_work') {
      const existingGroup = currentGroup as PendingActivityGroup | null;
      if (existingGroup && (existingGroup.deferredWork || existingGroup.steps.length > 0)) {
        flushGroup({ settle: true });
        lastToolStep = null;
      }
      const isRunningWork = Boolean(ev.summary.isStreaming && inTurn);
      const group = ensureGroup(ev.workKey, isRunningWork);
      const workPluginNames = pluginNamesByWork.get(ev.workKey) ?? pluginNames;
      group.deferredWork = {
        key: ev.workKey,
        summary: ev.summary,
        ...(workPluginNames.size > 0 ? { pluginNames: workPluginNames } : {}),
      };
      if (Number.isFinite(ev.summary.startedAtMs)) {
        recordGroupTimestamp(group, ev.summary.startedAtMs, 'host');
      }
      if (Number.isFinite(ev.summary.endedAtMs)) {
        recordGroupTimestamp(group, ev.summary.endedAtMs, 'host', true);
      }
      if (ev.localAtMs !== undefined) {
        recordGroupTimestamp(group, ev.localAtMs, 'local');
      }
      if (isRunningWork && ev.summary.lines && ev.summary.lines.length > 0) {
        const lineSteps = historyWorkLinesToActivitySteps(
          ev.summary.lines,
          ev.workKey,
          workPluginNames,
          ev.summary.pluginCalls,
        );
        group.steps.push(...lineSteps);
      }
      continue;
    }
    if (ev.kind === 'user') {
      flushGroup({ settle: true });
      lastToolStep = null;
      items.push({
        kind: 'user',
        key: ev.key,
        ...(ev.clientId ? { clientId: ev.clientId } : {}),
        ...(ev.timestampMs !== undefined ? { createdAtMs: ev.timestampMs } : {}),
        ...(ev.delivery ? { delivery: ev.delivery } : {}),
        text: ev.text,
        ...(ev.images ? { images: ev.images } : {}),
        ...(ev.files ? { files: ev.files } : {}),
        ...(ev.automationOrigin ? { automationOrigin: ev.automationOrigin } : {}),
        ...(ev.sender ? { sender: ev.sender } : {}),
        ...(ev.fallbackRoute ? { fallbackRoute: ev.fallbackRoute } : {}),
      });
      continue;
    }
    if (ev.kind === 'assistant') {
      flushGroup({ settle: true, closingTimestampMs: ev.timestampMs, closingClock: ev.clock });
      lastToolStep = null;
      items.push({
        kind: 'assistant',
        key: ev.key,
        ...(ev.clientId ? { clientId: ev.clientId } : {}),
        ...(ev.timestampMs !== undefined ? { createdAtMs: ev.timestampMs } : {}),
        text: ev.text,
        ...(ev.isLive ? { isLive: true } : {}),
        ...(ev.stateKey ? { stateKey: ev.stateKey } : {}),
        ...(ev.usage ? { usage: ev.usage } : {}),
        ...(ev.turnCompleted ? { turnCompleted: true } : {}),
        ...(ev.failedAttempt ? { failedAttempt: true } : {}),
      });
      continue;
    }
    if (ev.kind === 'mcp_app') {
      flushGroup({ settle: true, closingTimestampMs: ev.timestampMs, closingClock: ev.clock });
      lastToolStep = null;
      items.push({ kind: 'mcp_app', key: ev.key, ...(ev.clientId ? { clientId: ev.clientId } : {}), app: ev.app });
      continue;
    }
    if (ev.kind === 'error') {
      flushGroup({ settle: true, closingTimestampMs: ev.timestampMs, closingClock: ev.clock });
      lastToolStep = null;
      items.push({ kind: 'error', key: ev.key, text: ev.text });
      continue;
    }
    if (ev.kind === 'task_move') {
      flushGroup({ settle: true, closingTimestampMs: ev.timestampMs, closingClock: ev.clock });
      lastToolStep = null;
      items.push({ kind: 'task_move', key: ev.key, divider: ev.divider });
      continue;
    }
    if (ev.kind === 'route_divider') {
      flushGroup({ settle: true, closingTimestampMs: ev.timestampMs, closingClock: ev.clock });
      lastToolStep = null;
      const previous = items[items.length - 1];
      const collapsedClientIds: string[] = [];
      if (previous?.kind === 'route_divider' && isRepeatedIdleGap(previous.divider, ev.divider)) {
        items.pop();
        collapsedClientIds.push(...(previous.collapsedClientIds ?? []));
        if (previous.clientId) collapsedClientIds.push(previous.clientId);
      }
      items.push({
        kind: 'route_divider',
        key: ev.key,
        ...(ev.clientId ? { clientId: ev.clientId } : {}),
        ...(collapsedClientIds.length > 0 ? { collapsedClientIds } : {}),
        divider: ev.divider,
      });
      continue;
    }
    if (ev.kind === 'answer_reply') {
      flushGroup({ settle: true });
      lastToolStep = null;
      continue;
    }
    if (ev.kind === 'ask_user') {
      flushGroup({ settle: true, closingTimestampMs: ev.timestampMs, closingClock: ev.clock });
      lastToolStep = null;
      items.push({
        kind: 'ask_user',
        key: ev.key,
        ...(ev.requestId ? { requestId: ev.requestId } : {}),
        ...(ev.answerClientId ? { answerClientId: ev.answerClientId } : {}),
        ...(ev.answerText ? { answerText: ev.answerText } : {}),
        ...(ev.images ? { images: ev.images } : {}),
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
        ...(ev.sourceKey ? { sourceKey: ev.sourceKey } : {}),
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
      const group = ensureGroup(ev.key, Boolean(ev.step.running));
      recordGroupTimestamp(group, ev.timestampMs, ev.clock ?? 'host');
      if (ev.localAtMs !== undefined) {
        recordGroupTimestamp(group, ev.localAtMs, 'local');
      }
      group.steps.push(ev.step);
      const entry = {
        step: ev.step,
        group,
        rawToolName: ev.rawToolName,
        mcpToolName: ev.mcpToolName,
        rawInput: ev.rawInput,
      };
      if (ev.step.toolUseId) {
        stepByToolUseId.set(ev.step.toolUseId, entry);
      }
      lastToolStep = entry;
      continue;
    }
    if (ev.kind === 'tool_result') {
      const pairedById = ev.toolUseId ? stepByToolUseId.get(ev.toolUseId) : undefined;
      const targetEntry =
        pairedById ??
        (lastToolStep && lastToolStep.step.outputText === undefined ? lastToolStep : undefined);
      // Shell, file-read, edit, and search tools return raw command output, source files, or test
      // fixtures — never promote arbitrary JSON/text from those tools into auto-previewed media or
      // download chips.
      const media = isCodingOrShellTool(targetEntry?.step, targetEntry?.rawToolName)
        ? []
        : extractToolResultMedia(ev.rawResult, { allowLegacyTextFiles: true });
      if (targetEntry) {
        if (currentGroup && targetEntry.group === currentGroup) {
          recordGroupTimestamp(currentGroup, ev.timestampMs, ev.clock ?? 'host', true);
        }
        targetEntry.step.outputText = ev.outputText;
        targetEntry.step.isError = ev.isError || resultSaysFailed(ev, targetEntry);
        targetEntry.step.running = false;
        const startedTask =
          targetEntry.step.isError || (!pairedById && ev.toolUseId && targetEntry.step.toolUseId)
          ? null
          : startedTaskFromTool(targetEntry.mcpToolName ?? targetEntry.rawToolName, targetEntry.rawInput, [
              ev.rawResult,
              ev.outputText,
            ]);
        if (startedTask) targetEntry.step.startedTask = startedTask;
        else delete targetEntry.step.startedTask;
        appendGroupMedia(targetEntry.group, media);
      } else {
        const group = ensureGroup(ev.key, false);
        recordGroupTimestamp(group, ev.timestampMs, ev.clock ?? 'host');
        const failed = ev.isError || resultSaysFailed(ev);
        group.steps.push({
          id: ev.key,
          category: 'other',
          verb: failed ? 'Error' : 'Result',
          verbKey: failed ? 'error' : 'result',
          target: collapseSingleLine(ev.outputText).slice(0, 120),
          monoTarget: true,
          outputText: ev.outputText,
          isError: failed,
        });
        appendGroupMedia(group, media);
      }
    }
  }

  // If the turn is still running and the trailing item is an activity group, mark it active
  // and mark any unsettled tool step (or trailing thinking step) as `running` so the UI
  // highlights the currently executing line with the luminance/color shimmer animation.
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
      (s) => s.category !== 'thinking' && s.outputText === undefined,
    );
    for (const step of unsettled) {
      step.running = true;
    }
  }
  flushGroup();

  // Deduplicate tool_result media URLs only when the immediately following assistant reply
  // actually renders them as a Markdown image or link destination (ignoring code spans/fences).
  for (let i = 0; i < items.length - 1; i += 1) {
    const cur = items[i]!;
    const next = items[i + 1]!;
    if (cur.kind !== 'activity' || !cur.media?.length || next.kind !== 'assistant' || next.failedAttempt) continue;
    const renderedUrls = extractRenderedMarkdownMediaUrls(next.text);
    if (renderedUrls.size === 0) continue;
    const filtered = cur.media.filter((entry) => !renderedUrls.has(entry.url));
    if (filtered.length === cur.media.length) continue;
    next.carriesToolMedia = true;
    if (filtered.length > 0) {
      cur.media = filtered;
    } else {
      delete cur.media;
    }
  }

  return items;
}

/**
 * Converts hydrated raw work-group messages (returned by `local-db:messages:work-details`)
 * into flat `ActivityStep[]` + `TranscriptToolMedia[]` for on-demand expansion.
 */
export function buildActivityStepsFromWorkMessages(
  messages: readonly RawMessage[],
  pluginNames?: PluginNames,
): { steps: ActivityStep[]; media: TranscriptToolMedia[] } {
  if (messages.length === 0) return { steps: [], media: [] };
  const built = buildTranscriptItems(messages, null, false, pluginNames ? { pluginNames } : undefined);
  const steps: ActivityStep[] = [];
  const media: TranscriptToolMedia[] = [];
  const mediaKeys = new Set<string>();
  for (const item of built) {
    if (item.kind === 'activity') {
      steps.push(...item.steps);
      if (item.media) {
        for (const m of item.media) {
          const key = `${m.kind}:${m.url}`;
          if (!mediaKeys.has(key)) {
            mediaKeys.add(key);
            media.push(m);
          }
        }
      }
    } else if (item.kind === 'assistant' && item.text.trim()) {
      // Progress prose interleaved inside a folded work group appears as a concise thought step.
      const trimmed = item.text.trim();
      steps.push({
        id: `work-prose-${item.key}`,
        category: 'thinking',
        verb: item.failedAttempt ? 'Failed attempt' : 'Thought',
        verbKey: item.failedAttempt ? 'failedAttempt' : 'thought',
        target: collapseSingleLine(trimmed).slice(0, 160),
        monoTarget: false,
        outputText: trimmed,
      });
    }
  }
  return { steps, media };
}

/**
 * Strips fenced code blocks and inline code spans from Markdown, then collects image and link
 * destination URLs that ReactMarkdown will actually render.
 */
function extractRenderedMarkdownMediaUrls(markdown: string): Set<string> {
  const urls = new Set<string>();
  if (!markdown.includes('](') && !markdown.includes('][')) return urls;

  // 1. Drop fenced code blocks (``` or ~~~) and 4-space/tab indented CommonMark code blocks.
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

  // 2. Strip inline code spans (`...`, ``...``, etc.) and HTML comments (`<!-- ... -->`).
  const withoutCode = proseLines
    .join('\n')
    .replace(/(`+)([\s\S]*?)\1/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');

  // 3. Collect reference-style definitions `[id]: url`.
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

  const isEscapedAt = (source: string, index: number): boolean => {
    let slashes = 0;
    for (let i = index - 1; i >= 0 && source[i] === '\\'; i -= 1) {
      slashes += 1;
    }
    return slashes % 2 === 1;
  };

  // 4. Inline images & links: `![alt](url)` or `[label](url)` (ignoring backslash-escaped openers).
  const inlineRe = /!?\[(?:[^\]\\]|\\.)*\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
  while ((match = inlineRe.exec(withoutCode)) !== null) {
    const startIdx = match.index;
    const bracketIdx = withoutCode[startIdx] === '!' ? startIdx + 1 : startIdx;
    // Skip `\[label](url)` (escaped `[`) and `\![alt](url)` when only `!` is escaped?
    // Note: in CommonMark `\![alt](url)` still renders as a link `[alt](url)`, whereas `\[label](url)` is plain text.
    if (isEscapedAt(withoutCode, bracketIdx)) continue;
    const dest = (match[1] ?? match[2] ?? '').trim();
    if (dest) urls.add(dest);
  }

  // 5. Reference images & links: `![alt][id]` or `[label][id]`.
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
