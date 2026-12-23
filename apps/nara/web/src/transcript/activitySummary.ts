import type { HistoryWorkSummary } from '../historyView';
import {
  capitalizeFirstLocalized,
  selectPluralCategory,
  translate,
  type MessageKey,
  type SupportedLocale,
} from '../i18n/core';
import { pluginDisplayName, readPluginCall } from '../pluginCalls';
import { asRecord } from '../record';
import {
  extractApplyPatchEntries,
  parseEditToolInput,
  readToolCommandCwd,
  readToolCommandInput,
  readToolFilePath,
  type ToolStepInput,
} from '../toolStepInput';
import { basenameOf, collapseSingleLine, formatJsonOrText, readString } from './contentParsing';
import {
  MAX_LIVE_ACTIVITY_STEPS,
  type ActivityGroupView,
  type ActivityStep,
  type ActivityVerbKey,
} from './types';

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

const COMMAND_TOOL_NAMES = new Set(['bash', 'exec', 'run_command', 'shell', 'terminal']);
const SEARCH_TOOL_NAMES = new Set([
  'grep',
  'rg',
  'grep_search',
  'glob',
  'find',
  'find_by_name',
  'websearch',
  'web_search',
  'search_web',
]);
const GREP_TOOL_NAMES = new Set(['grep', 'rg', 'grep_search']);
const READ_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'view_file',
  'ls',
  'list_dir',
  'webfetch',
  'web_fetch',
]);
const EDIT_TOOL_NAMES = new Set([
  'edit',
  'multiedit',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write',
  'write_file',
  'write_to_file',
  'file_change',
  'apply_patch',
]);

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

function pickLivePreviewSteps(steps: readonly ActivityStep[], maxLive: number): readonly ActivityStep[] {
  const tail = steps.slice(-maxLive);
  if (steps.length <= maxLive || maxLive < 2 || tail.some((step) => step.running)) return tail;
  const hiddenRunning = steps
    .slice(0, -maxLive)
    .reverse()
    .find((step) => step.running);
  return hiddenRunning ? [hiddenRunning, ...tail.slice(1)] : tail;
}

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

function looksLikeShellCommand(text: string): boolean {
  if (!text) return false;
  return (
    /&&|\|\||\||\n/.test(text) ||
    /^(git|rg|fd|eza|ls|cat|head|tail|grep|find|sed|awk|python3?|node|pnpm|npm|yarn|bun|npx|curl|wget|cd|mkdir|cp|mv|rm|trash|docker|kubectl|wrangler|cargo|go|make|sh|bash|zsh|for\s+\w+\s+in)\b/.test(
      text.trim(),
    )
  );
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

interface ToolCallContext {
  id: string;
  rawName: string;
  lower: string;
  rawInput: unknown;
  inp: Record<string, unknown> | null;
  acpKind?: string;
  toolUseId?: string;
  running?: boolean;
}

function describeSearchToolCall(ctx: ToolCallContext): ActivityStep {
  const isWeb = ctx.lower.includes('web');
  const isGrep = GREP_TOOL_NAMES.has(ctx.lower);
  const pattern = readString(ctx.inp?.pattern) ?? readString(ctx.inp?.Query) ?? readString(ctx.inp?.query);
  const searchPath =
    readString(ctx.inp?.path) ?? readString(ctx.inp?.SearchPath) ?? readString(ctx.inp?.SearchDirectory);
  const glob = readString(ctx.inp?.glob) ?? readString(ctx.inp?.Pattern);

  let target = ctx.rawName;
  if (isWeb) {
    target = pattern ? `"${pattern}"` : ctx.rawName;
  } else if (isGrep && pattern) {
    target = searchPath ? `${basenameOf(searchPath)} "${pattern}"` : `"${pattern}"`;
  } else if (pattern || glob) {
    const expr = pattern ?? glob ?? '';
    target = searchPath ? `${basenameOf(searchPath)} ${expr}` : expr;
  }

  return {
    id: ctx.id,
    category: 'search',
    verb: isWeb ? 'Search' : isGrep ? 'Grep' : 'Glob',
    verbKey: isWeb ? 'search' : isGrep ? 'grep' : 'glob',
    target: collapseSingleLine(target),
    monoTarget: false,
    toolUseId: ctx.toolUseId,
    inputText: formatJsonOrText(ctx.inp),
    running: ctx.running,
  };
}

function describeReadToolCall(ctx: ToolCallContext, filePath: string | null): ActivityStep {
  const url = readString(ctx.inp?.url) ?? readString(ctx.inp?.Url);
  const isFetch = ctx.lower.includes('fetch') || ctx.acpKind === 'fetch';
  const isList = ctx.lower === 'ls' || ctx.lower === 'list_dir';
  const target = isFetch ? (url ?? ctx.rawName) : filePath ? basenameOf(filePath) : ctx.rawName;

  return {
    id: ctx.id,
    category: 'read',
    verb: isFetch ? 'Fetched' : isList ? 'Listed' : 'Read',
    verbKey: isFetch ? 'fetched' : isList ? 'listed' : 'read',
    target: collapseSingleLine(target),
    monoTarget: false,
    filePath: !isFetch && !isList && filePath ? filePath : undefined,
    toolUseId: ctx.toolUseId,
    inputText: filePath ?? url ?? formatJsonOrText(ctx.inp),
    running: ctx.running,
  };
}

function resolvePatchPath(filePath: string, cwd: string | null): string {
  if (
    !cwd ||
    filePath.startsWith('/') ||
    filePath.startsWith('\\') ||
    filePath.startsWith('~/') ||
    /^[a-zA-Z]:[\\/]/.test(filePath)
  ) {
    return filePath;
  }
  const sep = cwd.includes('\\') && !cwd.includes('/') ? '\\' : '/';
  const base = cwd.replace(/[\\/]+$/, '');
  const rel = filePath.replace(/^(?:\.[\\/])+/, '');
  const normalizedRel = sep === '\\' ? rel.replace(/\//g, '\\') : rel;
  if (!base) {
    return /^[\\/]+$/.test(cwd) ? `${sep}${normalizedRel}` : filePath;
  }
  return `${base}${sep}${normalizedRel}`;
}

function describeEditToolCall(ctx: ToolCallContext, filePath: string | null): ActivityStep {
  const isWrite = ctx.lower.includes('write');
  const editInput = parseEditToolInput(ctx.rawInput, ctx.inp);
  let target = '';
  let changedPath: string | null = null;
  let changedFiles: string[] | undefined;
  let removed = ctx.acpKind === 'delete';

  if (editInput?.kind === 'fileChange' && editInput.changes.length > 0) {
    const firstPath = editInput.changes[0]!.path;
    target =
      editInput.changes.length > 1
        ? `${basenameOf(firstPath)} (+${editInput.changes.length - 1})`
        : basenameOf(firstPath);
    const only = editInput.changes.length === 1 ? editInput.changes[0] : undefined;
    changedPath = only ? (only.movePath ?? only.path) : null;
    removed ||= only?.action === 'delete';
    if (!only) {
      changedFiles = editInput.changes
        .filter((change) => change.action !== 'delete')
        .map((change) => change.movePath ?? change.path)
        .filter(Boolean);
    }
  } else if (editInput?.kind === 'applyPatch') {
    const patched = extractApplyPatchEntries(editInput.patch);
    const patchCwd = readToolCommandCwd(ctx.inp);
    const [only] = patched;
    if (only) {
      const name = basenameOf(only.path);
      target = patched.length > 1 ? `${name} (+${patched.length - 1})` : name;
      changedPath = patched.length === 1 ? resolvePatchPath(only.movePath ?? only.path, patchCwd) : null;
      removed ||= patched.length === 1 && only.action === 'Delete';
      if (patched.length > 1) {
        changedFiles = patched
          .filter((entry) => entry.action !== 'Delete')
          .map((entry) => resolvePatchPath(entry.movePath ?? entry.path, patchCwd))
          .filter(Boolean);
      }
    }
  } else if (Array.isArray(ctx.inp?.changes) && ctx.inp.changes.length > 0) {
    const first = asRecord(ctx.inp.changes[0]);
    const firstPath = readString(first?.path);
    if (firstPath) {
      target =
        ctx.inp.changes.length > 1
          ? `${basenameOf(firstPath)} (+${ctx.inp.changes.length - 1})`
          : basenameOf(firstPath);
      changedPath = null;
    }
  }

  if (!target && filePath) {
    target = basenameOf(filePath);
    changedPath = filePath;
  }

  return {
    id: ctx.id,
    category: 'edit',
    verb: isWrite ? 'Wrote' : 'Edited',
    verbKey: isWrite ? 'wrote' : 'edited',
    target: collapseSingleLine(target || ctx.rawName),
    monoTarget: false,
    filePath: !removed && changedPath ? changedPath : undefined,
    ...(changedFiles?.length ? { changedFiles } : {}),
    toolUseId: ctx.toolUseId,
    inputText: formatJsonOrText(ctx.inp ?? (typeof ctx.rawInput === 'string' ? ctx.rawInput : null)),
    ...(editInput ? { toolInput: editInput } : {}),
    running: ctx.running,
  };
}

function describeGenericToolCall(ctx: ToolCallContext, filePath: string | null): ActivityStep {
  const mcp = humanizeMcpName(ctx.rawName);
  const detail =
    readString(ctx.inp?.description) ??
    readString(ctx.inp?.prompt) ??
    readString(ctx.inp?.query) ??
    readString(ctx.inp?.url) ??
    (filePath ? basenameOf(filePath) : null) ??
    readString(ctx.inp?.title);

  if (mcp) {
    const target = [mcp.prefix, detail].filter(Boolean).join(' · ');
    return {
      id: ctx.id,
      category: 'other',
      verb: mcp.verb,
      target: collapseSingleLine(target || ctx.rawName),
      monoTarget: false,
      toolUseId: ctx.toolUseId,
      inputText: formatJsonOrText(ctx.inp),
      running: ctx.running,
    };
  }

  return {
    id: ctx.id,
    category: 'other',
    verb: ctx.rawName.length <= 28 ? ctx.rawName : 'Tool',
    verbKey: ctx.rawName.length <= 28 ? undefined : 'tool',
    target: collapseSingleLine(detail ?? (ctx.rawName.length > 28 ? ctx.rawName : '')),
    monoTarget: false,
    toolUseId: ctx.toolUseId,
    inputText: formatJsonOrText(ctx.inp),
    running: ctx.running,
  };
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

  const commandInput = readToolCommandInput(inp);
  const isEditAcpKind = acpKind === 'edit' || acpKind === 'delete' || acpKind === 'move';

  if (
    COMMAND_TOOL_NAMES.has(lower) ||
    acpKind === 'execute' ||
    (commandInput !== null &&
      !isEditAcpKind &&
      !lower.includes('read') &&
      !lower.includes('edit') &&
      !EDIT_TOOL_NAMES.has(lower)) ||
    looksLikeShellCommand(rawName)
  ) {
    const rawCmd = commandInput?.command ?? rawName;
    const isRawCommandText = rawCmd.includes('\n') || rawCmd.length > 90;
    const inputText = isRawCommandText ? rawCmd : formatJsonOrText(inp);
    const toolInput: ToolStepInput | undefined = commandInput
      ? { kind: 'command', command: commandInput.command, cwd: commandInput.cwd }
      : isRawCommandText
        ? { kind: 'command', command: rawCmd, cwd: readToolCommandCwd(inp) }
        : undefined;
    return {
      id: opts.id,
      category: 'command',
      verb: 'Ran',
      verbKey: 'ran',
      target: collapseSingleLine(rawCmd),
      monoTarget: true,
      toolUseId: opts.toolUseId,
      inputText,
      ...(toolInput ? { toolInput } : {}),
      running: opts.running,
    };
  }

  const ctx: ToolCallContext = {
    id: opts.id,
    rawName,
    lower,
    rawInput: opts.input,
    inp,
    acpKind,
    toolUseId: opts.toolUseId,
    running: opts.running,
  };

  if (SEARCH_TOOL_NAMES.has(lower) || acpKind === 'search') {
    return describeSearchToolCall(ctx);
  }

  const filePath = readToolFilePath(inp);

  if (READ_TOOL_NAMES.has(lower) || acpKind === 'read' || acpKind === 'fetch') {
    return describeReadToolCall(ctx, filePath);
  }

  if (EDIT_TOOL_NAMES.has(lower) || acpKind === 'edit' || acpKind === 'delete' || acpKind === 'move') {
    return describeEditToolCall(ctx, filePath);
  }

  return describeGenericToolCall(ctx, filePath);
}

function formatPluralClause(
  locale: SupportedLocale,
  count: number,
  oneKey: MessageKey,
  manyKey: MessageKey,
): string {
  return translate(locale, selectPluralCategory(count, locale) === 'one' ? oneKey : manyKey, { count });
}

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
      formatPluralClause(
        locale,
        commands,
        'thread.activity.summary.commandOne',
        'thread.activity.summary.commandMany',
      ),
    );
  }
  if (searches > 0) {
    clauses.push(
      formatPluralClause(
        locale,
        searches,
        'thread.activity.summary.searchOne',
        'thread.activity.summary.searchMany',
      ),
    );
  }
  if (reads > 0) {
    clauses.push(
      formatPluralClause(locale, reads, 'thread.activity.summary.readOne', 'thread.activity.summary.readMany'),
    );
  }
  if (edits > 0) {
    clauses.push(
      formatPluralClause(locale, edits, 'thread.activity.summary.editOne', 'thread.activity.summary.editMany'),
    );
  }
  if (others > 0) {
    clauses.push(
      formatPluralClause(locale, others, 'thread.activity.summary.otherOne', 'thread.activity.summary.otherMany'),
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

export function buildActivityHeaderLabel(
  steps: readonly ActivityStep[],
  running: boolean,
  locale: SupportedLocale = 'en',
  deferredSummary?: Pick<HistoryWorkSummary, 'toolCount' | 'messageCount'> | null,
): string {
  if (!running) {
    const onlyWorkLineSteps = steps.length > 0 && steps.every((step) => step.id.includes(':line:'));
    if ((steps.length === 0 || onlyWorkLineSteps) && deferredSummary) {
      if (deferredSummary.toolCount > 0) {
        return capitalizeFirstLocalized(
          formatPluralClause(
            locale,
            deferredSummary.toolCount,
            'thread.activity.summary.otherOne',
            'thread.activity.summary.otherMany',
          ),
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
