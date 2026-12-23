import { isOwnQuestion } from '@cindy/maker-shared/message-search';
import type { RawMessage } from '../types';
import { isOtherMember } from '../sharedAuthor';
import type { TranscriptItem } from '../transcriptModel';

export const PROMPT_PAGE = 200;

export interface PromptEntry {
  clientId: string;
  preview: string;
  attachmentsOnly?: true;
}

export interface PromptPage {
  entries: PromptEntry[];
  before: unknown;
  clearedAtMs: number | undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 240);
}

function isOwnPrompt(item: Record<string, unknown>, viewerAccountId: string | null): boolean {
  const sender = asRecord(item.sender);
  const accountId = sender?.sharedAuthorAccountId;
  if (viewerAccountId && typeof accountId === 'string' && accountId) {
    return accountId === viewerAccountId && isOwnQuestion({ ...sender, sharedAuthorName: undefined }, null);
  }
  return item.isOwn !== false;
}

export function parsePromptPage(raw: unknown, viewerAccountId: string | null = null): PromptPage {
  const page = asRecord(raw);
  const list = Array.isArray(raw) ? raw : page?.entries;
  if (!Array.isArray(list)) throw new Error('Unexpected message index');
  const entries = list.flatMap((entry): PromptEntry[] => {
    const item = asRecord(entry);
    if (!item || typeof item.id !== 'string' || !item.id) return [];
    if (item.isAnswer === true || item.orcaSource || !isOwnPrompt(item, viewerAccountId)) return [];
    const preview = typeof item.preview === 'string' ? oneLine(item.preview) : '';
    if (!preview && item.attachmentsOnly !== true) return [];
    return [
      { clientId: item.id, preview, ...(item.attachmentsOnly === true ? { attachmentsOnly: true as const } : {}) },
    ];
  });
  return {
    entries,
    before: page?.hasMore === true && page.nextCursor ? page.nextCursor : null,
    clearedAtMs: typeof page?.clearedAtMs === 'number' ? page.clearedAtMs : undefined,
  };
}

export function loadedPrompts(
  items: readonly TranscriptItem[],
  viewerAccountId: string | null = null,
): PromptEntry[] {
  return items.flatMap((item): PromptEntry[] => {
    if (item.kind !== 'user' || !item.clientId) return [];
    if (item.sender || item.automationOrigin || item.hookSource) return [];
    if (isOtherMember(item.sharedAuthor, viewerAccountId)) return [];
    const preview = oneLine(item.text);
    if (preview) return [{ clientId: item.clientId, preview }];
    return item.images?.length || item.files?.length
      ? [{ clientId: item.clientId, preview: '', attachmentsOnly: true }]
      : [];
  });
}

export function mergePrompts(
  indexed: readonly PromptEntry[],
  loaded: readonly PromptEntry[],
): PromptEntry[] {
  if (indexed.length === 0) return [...loaded];
  const known = new Set(indexed.map((entry) => entry.clientId));
  const firstShared = loaded.findIndex((entry) => known.has(entry.clientId));
  const fresh = loaded.filter((entry) => !known.has(entry.clientId));
  if (fresh.length === 0) return [...indexed];
  const older = firstShared < 0 ? [] : fresh.filter((entry) => loaded.indexOf(entry) < firstShared);
  const newer = fresh.filter((entry) => !older.includes(entry));
  return [...older, ...indexed, ...newer];
}

export function dropRemovedPrompts(
  indexed: readonly PromptEntry[],
  messages: readonly RawMessage[],
  loaded: readonly PromptEntry[],
): PromptEntry[] {
  const oldest = loaded[0]?.clientId;
  const from = oldest ? indexed.findIndex((entry) => entry.clientId === oldest) : -1;
  if (from < 0) return [...indexed];
  const present = new Set(messages.map((message) => message.clientId));
  return indexed.filter((entry, position) => position < from || present.has(entry.clientId));
}
