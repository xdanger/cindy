import { answerKey, withdrawnQuestionDraftText } from '@cindy/maker-shared/interaction';
import { askUserDraftStore, unwrapInteractionRequest } from './interactionQuestionModel';
import { isThreadOnDevice } from './threadKey';
import { parseContent } from './transcript/contentParsing';
import type { InteractionQuestion, PendingInteractionEntry, RawMessage } from './types';

const NO_ENTRIES: readonly PendingInteractionEntry[] = Object.freeze([]);

function entryRequestId(entry: PendingInteractionEntry): string {
  return entry.request?.requestId ?? entry.requestId ?? '';
}

function draftKey(threadId: string, requestId: string): string {
  return `${threadId}::${requestId}`;
}

export function withdrawnAnswerKey(question: InteractionQuestion, index: number): string {
  return answerKey({ ...question, question: question.question ?? '', options: undefined }) || `q_${index}`;
}

class WithdrawnQuestionStore {
  private byThread = new Map<string, readonly PendingInteractionEntry[]>();
  private texts = new Map<string, Record<string, string>>();
  private readonly withdrawnKeys = new Set<string>();
  private focusRequestId: string | null = null;
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  list(threadId: string): readonly PendingInteractionEntry[] {
    return this.byThread.get(threadId) ?? NO_ENTRIES;
  }

  isWithdrawn(threadId: string, requestId: string | undefined): boolean {
    return requestId !== undefined && this.withdrawnKeys.has(draftKey(threadId, requestId));
  }

  hasAny(): boolean {
    return this.byThread.size > 0;
  }

  retain(threadId: string, requestId: string, withdrawalReason: string, persistId?: string): boolean {
    const current = this.list(threadId);
    const existing = current.find((entry) => entryRequestId(entry) === requestId);
    if (existing?.request) {
      const request = existing.request;
      const nextReason = request.withdrawalReason || withdrawalReason;
      const nextPersistId = existing.persistId ?? persistId;
      if (nextReason !== request.withdrawalReason || nextPersistId !== existing.persistId) {
        this.write(
          threadId,
          current.map((entry) =>
            entry === existing
              ? {
                  request: { ...request, withdrawalReason: nextReason },
                  ...(nextPersistId ? { persistId: nextPersistId } : {}),
                }
              : entry,
          ),
        );
      }
      return true;
    }
    const source = askUserDraftStore.getSource(threadId, requestId);
    const draft = askUserDraftStore.get(threadId, requestId);
    const request = source ? unwrapInteractionRequest(source) : null;
    if (!draft || !request || !Array.isArray(request.questions)) return false;
    const texts = Object.create(null) as Record<string, string>;
    request.questions.forEach((question, index) => {
      const key = withdrawnAnswerKey(question, index);
      const text = withdrawnQuestionDraftText(
        draft.customTexts[key] ?? '',
        draft.selectedOptions[key] ?? [],
      );
      if (text.trim()) texts[key] = text;
    });
    if (Object.keys(texts).length === 0) return false;
    const entryPersistId = source?.persistId ?? persistId;
    this.texts.set(draftKey(threadId, requestId), texts);
    this.withdrawnKeys.add(draftKey(threadId, requestId));
    askUserDraftStore.delete(threadId, requestId);
    this.write(threadId, [
      ...current,
      {
        request: { ...request, withdrawalReason },
        ...(entryPersistId ? { persistId: entryPersistId } : {}),
      },
    ]);
    return true;
  }

  retainDismissed(
    deviceId: string,
    threadId: string | null,
    requestId: string,
    withdrawalReason: string,
  ): boolean {
    const target =
      threadId ??
      askUserDraftStore.findThreadId(requestId, (candidate) => isThreadOnDevice(candidate, deviceId));
    return target ? this.retain(target, requestId, withdrawalReason) : false;
  }

  syncFromMessages(threadId: string, messages: readonly RawMessage[]): void {
    const waiting = new Set(askUserDraftStore.startedRequestIds(threadId));
    for (const entry of this.list(threadId)) {
      if (!entry.persistId || !entry.request?.withdrawalReason) waiting.add(entryRequestId(entry));
    }
    if (waiting.size === 0) return;
    for (const message of messages) {
      if (message.role !== 'ask_user') continue;
      const content = parseContent(message.content);
      if (!content || typeof content !== 'object' || Array.isArray(content)) continue;
      const row = content as Record<string, unknown>;
      if (typeof row.requestId !== 'string' || !waiting.has(row.requestId)) continue;
      if (row.status === 'answered') {
        askUserDraftStore.delete(threadId, row.requestId);
        continue;
      }
      if (row.status !== 'cancelled' || typeof row.withdrawalReason !== 'string') continue;
      this.retain(threadId, row.requestId, row.withdrawalReason, message.clientId ?? undefined);
    }
  }

  missingSources(
    threadId: string,
    pending: readonly PendingInteractionEntry[],
  ): { requestId: string; persistId: string }[] {
    const pendingIds = new Set(pending.map(entryRequestId));
    return askUserDraftStore.startedRequestIds(threadId).flatMap((requestId) => {
      const persistId = askUserDraftStore.getSource(threadId, requestId)?.persistId;
      return persistId && !pendingIds.has(requestId) ? [{ requestId, persistId }] : [];
    });
  }

  getTexts(threadId: string, requestId: string): Record<string, string> {
    return Object.assign(
      Object.create(null) as Record<string, string>,
      this.texts.get(draftKey(threadId, requestId)),
    );
  }

  setText(threadId: string, requestId: string, key: string, text: string): void {
    const texts = this.texts.get(draftKey(threadId, requestId));
    if (texts) texts[key] = text;
  }

  noteAnswerFocus(requestId: string): void {
    this.focusRequestId = requestId;
  }

  takeAnswerFocus(requestId: string): boolean {
    const matched = this.focusRequestId === requestId;
    this.focusRequestId = null;
    return matched;
  }

  release(threadId: string, requestId: string): void {
    const current = this.list(threadId);
    const next = current.filter((entry) => entryRequestId(entry) !== requestId);
    if (next.length === current.length) return;
    this.texts.delete(draftKey(threadId, requestId));
    this.write(threadId, next);
  }

  releaseThread(threadId: string): void {
    for (const entry of this.list(threadId)) this.release(threadId, entryRequestId(entry));
  }

  clear(): void {
    this.texts.clear();
    this.withdrawnKeys.clear();
    this.focusRequestId = null;
    if (this.byThread.size === 0) return;
    this.byThread.clear();
    this.notify();
  }

  private write(threadId: string, entries: readonly PendingInteractionEntry[]): void {
    if (entries.length > 0) this.byThread.set(threadId, entries);
    else this.byThread.delete(threadId);
    this.notify();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

export const withdrawnQuestionStore = new WithdrawnQuestionStore();
