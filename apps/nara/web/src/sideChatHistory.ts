import { parseHistoryWorkMessage } from './historyView';
import { parseMessageTimestamp } from './messageOrder';
import type { RawMessage, UnifiedThread } from './types';

export function sideChatCreatedAtOf(
  session: Record<string, unknown> | null | undefined,
): number | undefined {
  if (!session || (session.source !== 'side-chat' && session.sideChatPromoted !== true)) {
    return undefined;
  }
  const createdAt = parseMessageTimestamp(session.createdAt);
  return createdAt !== null && createdAt > 0 ? createdAt : undefined;
}

export function sideChatHistoryBoundary(
  thread: Pick<UnifiedThread, 'id' | 'sideChatCreatedAt'> | null | undefined,
  confirmedByThreadId?: ReadonlyMap<string, number>,
): number | undefined {
  if (!thread) return undefined;
  return thread.sideChatCreatedAt ?? confirmedByThreadId?.get(thread.id);
}

function precedesBoundary(message: RawMessage, boundary: number): boolean {
  const work = parseHistoryWorkMessage(message);
  if (work) {
    const endedAtMs = work.summary.endedAtMs;
    return typeof endedAtMs === 'number' && Number.isFinite(endedAtMs) && endedAtMs < boundary;
  }
  const ts = parseMessageTimestamp(message.createdAt);
  return ts !== null && ts < boundary;
}

export function hasMessageAfterBoundary(
  messages: RawMessage[],
  boundary: number | undefined,
): boolean {
  if (boundary === undefined) return messages.length > 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (!precedesBoundary(messages[i], boundary)) return true;
  }
  return false;
}

export function historyAfterBoundary(
  messages: RawMessage[],
  boundary: number | undefined,
): { messages: RawMessage[]; reachedBoundary: boolean } {
  if (boundary === undefined) return { messages, reachedBoundary: false };
  const kept = messages.filter((message) => !precedesBoundary(message, boundary));
  return kept.length === messages.length
    ? { messages, reachedBoundary: false }
    : { messages: kept, reachedBoundary: true };
}
