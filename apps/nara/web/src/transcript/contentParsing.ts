import { isContentToolFailureLike, isToolResultFailureLike } from '@cindy/maker-shared/message-presentation';
import { describeToolUse } from '@cindy/maker-shared/tool-use-descriptor';
import { asRecord, createNullMap } from '../record';
import type { ActivityStep } from './types';

const COMMAND_EXIT_FAILED = /^Command exited with code [1-9]\d*/m;

export function stripRedundantQuestionPrefix(text: string): string {
  const trimmed = text.trim();
  const stripped = trimmed.replace(/^the agent has a question\.?\s*/i, '').trim();
  return stripped || trimmed;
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

export function readString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function readPositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function readNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

export function collapseSingleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function basenameOf(filePath: string): string {
  const cleaned = filePath.replace(/[\\/]+$/, '');
  if (!cleaned) return filePath;
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

export function formatJsonOrText(value: unknown): string | undefined {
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

export function readStringRecord(raw: unknown): Record<string, string> | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const out = createNullMap<string>();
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

export function resultSaysFailed(
  result: { outputText: string; resultPreview?: string },
  call?: { step: Pick<ActivityStep, 'category'>; rawToolName?: string; rawInput?: unknown },
): boolean {
  const preview = result.resultPreview ?? result.outputText;
  if (!call || call.step.category === 'command') {
    if (COMMAND_EXIT_FAILED.test(result.outputText)) return true;
  }
  return call?.rawToolName
    ? isToolResultFailureLike(describeToolUse(call.rawToolName, call.rawInput), preview)
    : isContentToolFailureLike({ body: '', secondaryBody: preview });
}

export function extractToolOutputText(raw: unknown): { text: string; isError: boolean } {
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
