import { isContentToolFailureLike, isToolResultFailureLike } from '@cindy/maker-shared/message-presentation';
import { readToolProcessText } from '@cindy/maker-shared/tool-process-media';
import { describeToolUse } from '@cindy/maker-shared/tool-use-descriptor';
import { asRecord, createNullMap } from '../record';
import { readToolCommandInput } from '../toolStepInput';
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
  result: { outputText: string; resultPreview?: string; explicitIsError?: boolean },
  call?: { step: Pick<ActivityStep, 'category' | 'toolInput'>; rawToolName?: string; rawInput?: unknown },
): boolean {
  if (result.explicitIsError !== undefined) return result.explicitIsError;
  const preview = result.resultPreview ?? result.outputText;
  if (
    !call ||
    call.step.category === 'command' ||
    (call.step.category === 'edit' &&
      (call.step.toolInput?.kind === 'applyPatch' || readToolCommandInput(asRecord(call.rawInput)) !== null))
  ) {
    if (COMMAND_EXIT_FAILED.test(result.outputText)) return true;
  }
  return call?.rawToolName
    ? isToolResultFailureLike(describeToolUse(call.rawToolName, call.rawInput), preview)
    : isContentToolFailureLike({ body: '', secondaryBody: preview });
}

export function isToolResultWrapper(obj: Record<string, unknown>): boolean {
  return obj.type === 'tool_result' || 'toolUseId' in obj || 'tool_use_id' in obj;
}

function unwrapToolProcessMediaString(text: string): { text: string; unwrapped: boolean } {
  const next = readToolProcessText(text);
  return { text: (next ?? '').trim(), unwrapped: next !== text };
}

function unwrapToolProcessMediaBody(obj: Record<string, unknown>): string | Record<string, unknown> {
  if (!Array.isArray(obj.cindy_process_media)) return obj;
  try {
    const serialized = JSON.stringify(obj);
    const next = readToolProcessText(serialized);
    if (next === undefined || next === serialized) return obj;
    const bodyKeys = Object.keys(obj).filter(
      (key) => key !== 'cindy_process_media' && key !== 'cindy_process_media_omitted',
    );
    if (bodyKeys.length === 1 && typeof obj.text === 'string') {
      return next.trim();
    }
    return asRecord(JSON.parse(next)) ?? next.trim();
  } catch {
    return obj;
  }
}

function unwrapToolProcessMediaArray(
  items: readonly unknown[],
  preferText: boolean,
): { text: string; isError: boolean } | null {
  let sawProcessMedia = false;
  let onlyUnwrappedText = true;
  let isError = false;
  const textParts: string[] = [];
  const cleanedItems = items.map((item) => {
    if (typeof item === 'string') {
      const result = unwrapToolProcessMediaString(item);
      if (result.unwrapped) sawProcessMedia = true;
      if (result.text) textParts.push(result.text);
      return result.unwrapped ? result.text : item;
    }
    const obj = asRecord(item);
    if (!obj) {
      onlyUnwrappedText = false;
      return item;
    }
    if (obj.isError === true || obj.is_error === true) isError = true;
    const body = unwrapToolProcessMediaBody(obj);
    if (body !== obj) {
      sawProcessMedia = true;
      if (typeof body === 'string') {
        if (body) textParts.push(body);
        return body;
      }
      const bodyText = body.type === 'text' && typeof body.text === 'string' && Object.keys(body).length === 2
        ? body.text
        : null;
      const field =
        bodyText !== null
          ? bodyText.trim()
          : preferText
            ? (readString(body.text) ?? readString(body.content) ?? readString(body.output))
            : null;
      if (field) textParts.push(field);
      if (bodyText === null) onlyUnwrappedText = false;
      return body;
    }
    if (obj.type === 'text' && typeof obj.text === 'string') {
      const result = unwrapToolProcessMediaString(obj.text);
      if (result.unwrapped) sawProcessMedia = true;
      if (result.text) textParts.push(result.text);
      return result.unwrapped ? { ...obj, text: result.text } : item;
    }
    if (preferText) {
      const field = readString(obj.text) ?? readString(obj.content) ?? readString(obj.output);
      if (field !== null) textParts.push(field);
    }
    onlyUnwrappedText = false;
    return item;
  });
  if (!sawProcessMedia) return null;
  return {
    text:
      (preferText && textParts.length > 0) || onlyUnwrappedText
        ? textParts.join('\n')
        : (formatJsonOrText(cleanedItems) ?? ''),
    isError,
  };
}

export function extractToolOutputText(raw: unknown): { text: string; isError: boolean } {
  const parsed = parseContent(raw);
  if (typeof parsed === 'string') {
    return { text: unwrapToolProcessMediaString(parsed).text, isError: false };
  }
  if (Array.isArray(parsed)) {
    const unwrappedArray = unwrapToolProcessMediaArray(parsed, true);
    if (unwrappedArray !== null) {
      return unwrappedArray;
    }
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
    const body = unwrapToolProcessMediaBody(obj);
    if (typeof body === 'string') {
      return { text: body, isError };
    }
    const candidate = body.output ?? body.result ?? body.content ?? body.text ?? body.stdout ?? body.stderr;
    const isWrapperContent =
      body === obj &&
      ((candidate === body.content && isToolResultWrapper(body)) ||
        (candidate === body.text && body.type === 'text'));
    if (typeof candidate === 'string') {
      return { text: isWrapperContent ? unwrapToolProcessMediaString(candidate).text : candidate.trim(), isError };
    }
    const candidateObj = isWrapperContent ? asRecord(candidate) : null;
    if (candidateObj) {
      const unwrappedCandidate = unwrapToolProcessMediaBody(candidateObj);
      if (unwrappedCandidate !== candidateObj) {
        return {
          text:
            typeof unwrappedCandidate === 'string'
              ? unwrappedCandidate
              : (formatJsonOrText(unwrappedCandidate) ?? ''),
          isError,
        };
      }
    }
    if (Array.isArray(candidate) && isWrapperContent) {
      const nested = unwrapToolProcessMediaArray(candidate, false);
      if (nested !== null) {
        return { text: nested.text, isError: isError || nested.isError };
      }
    }
    if (candidate !== undefined) {
      return { text: formatJsonOrText(candidate) ?? '', isError };
    }
    return { text: formatJsonOrText(body) ?? '', isError };
  }
  return { text: String(parsed ?? ''), isError: false };
}
