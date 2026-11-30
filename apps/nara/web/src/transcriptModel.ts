/**
 * Transcript normalization, tool-result pairing, and Amp-style activity grouping.
 *
 * Handles all Cindy agent wire shapes:
 * - Separate SQLite rows (`role: 'thinking' | 'tool_use' | 'tool_result' | 'user' | 'assistant' | 'error'`)
 * - Content-block arrays (`[{ type: 'thinking' | 'tool_use' | 'tool_result' | 'text', ... }]`)
 * - All engines: Claude Code (`Bash/Read/Grep/...`), Codex (`exec/file_change/web_search`),
 *   Pi (`bash/read/edit/write/grep/find/ls`), and ACP (`toolName` display title + `acpKind`).
 */
import type { RawMessage } from './types';
import { translate, type MessageKey, type SupportedLocale } from './i18n';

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
    }
  | { kind: 'assistant'; key: string; text: string }
  | { kind: 'error'; key: string; text: string }
  | { kind: 'activity'; key: string; steps: ActivityStep[]; running: boolean };

export interface LiveStreamingTool {
  name: string;
  input?: unknown;
  acpKind?: string;
  detail?: string;
}

export interface LiveStreamingInput {
  text: string;
  thinking: string;
  tools: LiveStreamingTool[];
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
        commands === 1 ? 'thread.activity.summary.commandOne' : 'thread.activity.summary.commandMany',
        { count: commands },
      ),
    );
  }
  if (searches > 0) {
    clauses.push(
      translate(
        locale,
        searches === 1 ? 'thread.activity.summary.searchOne' : 'thread.activity.summary.searchMany',
        { count: searches },
      ),
    );
  }
  if (reads > 0) {
    clauses.push(
      translate(
        locale,
        reads === 1 ? 'thread.activity.summary.readOne' : 'thread.activity.summary.readMany',
        { count: reads },
      ),
    );
  }
  if (edits > 0) {
    clauses.push(
      translate(
        locale,
        edits === 1 ? 'thread.activity.summary.editOne' : 'thread.activity.summary.editMany',
        { count: edits },
      ),
    );
  }
  if (others > 0) {
    clauses.push(
      translate(
        locale,
        others === 1 ? 'thread.activity.summary.otherOne' : 'thread.activity.summary.otherMany',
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
  return locale === 'en' ? joined.charAt(0).toUpperCase() + joined.slice(1) : joined;
}

type FlatEvent =
  | {
      kind: 'user';
      key: string;
      text: string;
      images?: TranscriptUserImage[];
      files?: TranscriptUserFile[];
    }
  | { kind: 'assistant'; key: string; text: string }
  | { kind: 'error'; key: string; text: string }
  | { kind: 'thinking'; key: string; text: string; running?: boolean }
  | { kind: 'tool_use'; key: string; step: ActivityStep }
  | { kind: 'tool_result'; key: string; toolUseId?: string; outputText: string; isError: boolean };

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

function flattenMessage(msg: RawMessage, idx: number): FlatEvent[] {
  const key = msg.id || msg.clientId || `msg-${idx}`;
  const role = msg.role;
  const parsed = parseContent(msg.content);
  const msgToolUseId = readString(msg.toolUseId) ?? undefined;

  if (role === 'user') {
    if (typeof parsed === 'string') {
      return parsed.trim() ? [{ kind: 'user', key, text: parsed }] : [];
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
        return fallback ? [{ kind: 'user', key, text: fallback }] : [];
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
        },
      ];
    }
    const obj = asRecord(parsed);
    if (obj) {
      const images = parseTranscriptUserImages(obj.images);
      const files = parseTranscriptUserFiles(obj.files);
      const rawText = typeof obj.text === 'string' ? obj.text : typeof obj.content === 'string' ? obj.content : null;
      if (images.length > 0 || files.length > 0) {
        return [
          {
            kind: 'user',
            key,
            text: rawText?.trim() ? rawText : '',
            ...(images.length > 0 ? { images } : {}),
            ...(files.length > 0 ? { files } : {}),
          },
        ];
      }
      const text = readString(obj.text) ?? readString(obj.content) ?? formatJsonOrText(parsed);
      return text ? [{ kind: 'user', key, text }] : [];
    }
    const text = formatJsonOrText(parsed);
    return text ? [{ kind: 'user', key, text }] : [];
  }

  if (role === 'thinking') {
    const text =
      typeof parsed === 'string'
        ? parsed.trim()
        : readString(asRecord(parsed)?.thinking) ??
          readString(asRecord(parsed)?.text) ??
          formatJsonOrText(parsed) ??
          '';
    return text ? [{ kind: 'thinking', key, text }] : [];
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
      },
    ];
  }

  if (role === 'tool_result') {
    const obj = asRecord(parsed);
    const toolUseId = msgToolUseId ?? readString(obj?.toolUseId) ?? readString(obj?.tool_use_id) ?? undefined;
    const { text, isError } = extractToolOutputText(parsed);
    return [{ kind: 'tool_result', key, toolUseId, outputText: text, isError }];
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
        if (body) events.push({ kind: 'thinking', key: bKey, text: body });
      } else if (obj.type === 'tool_use') {
        const toolUseId = readString(obj.id) ?? readString(obj.toolUseId) ?? undefined;
        const toolName = readString(obj.name) ?? readString(obj.toolName) ?? 'Tool';
        const acpKind = readString(obj.acpKind) ?? undefined;
        events.push({
          kind: 'tool_use',
          key: bKey,
          step: describeToolCall({ id: bKey, toolName, input: obj.input ?? null, acpKind, toolUseId }),
        });
      } else if (obj.type === 'tool_result') {
        const toolUseId = readString(obj.tool_use_id) ?? readString(obj.toolUseId) ?? undefined;
        const { text, isError } = extractToolOutputText(obj);
        events.push({ kind: 'tool_result', key: bKey, toolUseId, outputText: text, isError });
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
export function buildTranscriptItems(
  messages: readonly RawMessage[],
  streaming?: LiveStreamingInput | null,
  inTurn = false,
): TranscriptItem[] {
  const flat: FlatEvent[] = [];
  messages.forEach((msg, idx) => {
    flat.push(...flattenMessage(msg, idx));
  });

  if (streaming) {
    if (streaming.thinking.trim()) {
      flat.push({ kind: 'thinking', key: 'live-thinking', text: streaming.thinking, running: inTurn });
    }
    streaming.tools.forEach((tool, idx) => {
      const parsedInput = tool.input !== undefined ? tool.input : parseContent(tool.detail ?? null);
      flat.push({
        kind: 'tool_use',
        key: `live-tool-${idx}`,
        step: describeToolCall({
          id: `live-tool-${idx}`,
          toolName: tool.name,
          input: parsedInput,
          acpKind: tool.acpKind,
          running: inTurn,
        }),
      });
    });
    if (streaming.text.trim()) {
      flat.push({ kind: 'assistant', key: 'live-text', text: streaming.text });
    }
  }

  const items: TranscriptItem[] = [];
  const stepByToolUseId = new Map<string, ActivityStep>();
  let currentGroup: { key: string; steps: ActivityStep[]; running: boolean } | null = null;
  let lastToolStep: ActivityStep | null = null;

  const flushGroup = () => {
    if (currentGroup && currentGroup.steps.length > 0) {
      items.push({
        kind: 'activity',
        key: currentGroup.key,
        steps: currentGroup.steps,
        running: currentGroup.running,
      });
    }
    currentGroup = null;
  };

  const ensureGroup = (key: string, running = false) => {
    if (!currentGroup) {
      currentGroup = { key: `act-${key}`, steps: [], running };
    } else if (running) {
      currentGroup.running = true;
    }
    return currentGroup;
  };

  for (const ev of flat) {
    if (ev.kind === 'user') {
      flushGroup();
      lastToolStep = null;
      items.push({
        kind: 'user',
        key: ev.key,
        text: ev.text,
        ...(ev.images ? { images: ev.images } : {}),
        ...(ev.files ? { files: ev.files } : {}),
      });
      continue;
    }
    if (ev.kind === 'assistant') {
      flushGroup();
      lastToolStep = null;
      items.push({ kind: 'assistant', key: ev.key, text: ev.text });
      continue;
    }
    if (ev.kind === 'error') {
      flushGroup();
      lastToolStep = null;
      items.push({ kind: 'error', key: ev.key, text: ev.text });
      continue;
    }
    if (ev.kind === 'thinking') {
      const group = ensureGroup(ev.key, Boolean(ev.running));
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
      const group = ensureGroup(ev.key, Boolean(ev.step.running));
      group.steps.push(ev.step);
      if (ev.step.toolUseId) {
        stepByToolUseId.set(ev.step.toolUseId, ev.step);
      }
      lastToolStep = ev.step;
      continue;
    }
    if (ev.kind === 'tool_result') {
      const targetStep =
        (ev.toolUseId ? stepByToolUseId.get(ev.toolUseId) : undefined) ??
        (lastToolStep && lastToolStep.outputText === undefined ? lastToolStep : undefined);
      if (targetStep) {
        targetStep.outputText = ev.outputText;
        targetStep.isError = ev.isError;
        targetStep.running = false;
      } else {
        const group = ensureGroup(ev.key, false);
        group.steps.push({
          id: ev.key,
          category: 'other',
          verb: ev.isError ? 'Error' : 'Result',
          verbKey: ev.isError ? 'error' : 'result',
          target: collapseSingleLine(ev.outputText).slice(0, 120),
          monoTarget: true,
          outputText: ev.outputText,
          isError: ev.isError,
        });
      }
    }
  }

  // If the turn is still running and the trailing item is an activity group, mark it active
  // and mark any unsettled tool step (or trailing thinking step) as `running` so the UI
  // highlights the currently executing line with the luminance/color shimmer animation.
  const trailing = currentGroup as { key: string; steps: ActivityStep[]; running: boolean } | null;
  if (trailing && inTurn) {
    trailing.running = true;
    const unsettled = trailing.steps.filter(
      (s) => s.category !== 'thinking' && s.outputText === undefined,
    );
    if (unsettled.length > 0) {
      for (const step of unsettled) {
        step.running = true;
      }
    } else {
      const last = trailing.steps[trailing.steps.length - 1];
      if (last && last.category === 'thinking') {
        last.running = true;
      }
    }
  }
  flushGroup();

  return items;
}
