import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askUserDraftStore } from './interactionQuestionModel';
import type { InteractionQuestion } from './types';
import { withdrawnQuestionStore } from './withdrawnQuestionStore';

const THREAD = 'dev-1::s-1';

function draft(
  requestId: string,
  questions: InteractionQuestion[],
  values: { picked?: Record<string, string[]>; typed?: Record<string, string>; skipped?: string[] },
  options: { threadId?: string; persistId?: string } = {},
) {
  askUserDraftStore.set(
    options.threadId ?? THREAD,
    requestId,
    {
      currentIndex: 0,
      selectedOptions: values.picked ?? {},
      customTexts: values.typed ?? {},
      skippedKeys: values.skipped ?? [],
    },
    {
      request: { requestId, kind: 'ask_user_question', delivery: 'async', questions },
      ...(options.persistId ? { persistId: options.persistId } : {}),
    },
  );
}

function withdrawnRow(requestId: string, withdrawalReason: string, clientId = `row-${requestId}`) {
  return {
    role: 'ask_user',
    clientId,
    content: JSON.stringify({ requestId, status: 'cancelled', withdrawalReason }),
  };
}

describe('withdrawnQuestionStore', () => {
  beforeEach(() => {
    askUserDraftStore.clear();
    withdrawnQuestionStore.clear();
  });
  afterEach(() => {
    askUserDraftStore.clear();
    withdrawnQuestionStore.clear();
  });

  it('keeps picked and typed text across every question', () => {
    draft(
      'r-1',
      [{ id: 'a', question: 'Formats?', multiSelect: true }, { id: 'b', question: 'Who?' }, { id: 'c', question: 'When?' }],
      { picked: { a: ['CSV', 'PDF'] }, typed: { a: 'and JSON', b: 'Finance' } },
      { persistId: 'row-1' },
    );

    expect(withdrawnQuestionStore.retain(THREAD, 'r-1', 'Found it')).toBe(true);

    expect(withdrawnQuestionStore.getTexts(THREAD, 'r-1')).toEqual({
      a: 'CSV\nPDF\nand JSON',
      b: 'Finance',
    });
    expect(withdrawnQuestionStore.list(THREAD)).toMatchObject([
      { persistId: 'row-1', request: { requestId: 'r-1', withdrawalReason: 'Found it' } },
    ]);
  });

  it('keeps nothing when the user wrote nothing or only skipped', () => {
    draft('r-1', [{ id: 'a', question: 'A?' }], { typed: { a: '   ' } });
    draft('r-2', [{ id: 'b', question: 'B?' }], { skipped: ['b'] });

    expect(withdrawnQuestionStore.retain(THREAD, 'r-1', 'x')).toBe(false);
    expect(withdrawnQuestionStore.retain(THREAD, 'r-2', 'x')).toBe(false);
    expect(withdrawnQuestionStore.retain(THREAD, 'unknown', 'x')).toBe(false);
    expect(withdrawnQuestionStore.hasAny()).toBe(false);
  });

  it('finds the task on the same computer when the notice names only the question', () => {
    draft('r-1', [{ id: 'a', question: 'A?' }], { typed: { a: 'yes' } });

    expect(withdrawnQuestionStore.retainDismissed('dev-2', null, 'r-1', 'x')).toBe(false);
    expect(withdrawnQuestionStore.retainDismissed('dev-1', null, 'r-1', 'x')).toBe(true);
    expect(withdrawnQuestionStore.list(THREAD)).toHaveLength(1);
  });

  it('recovers a withdrawal missed while offline from the task history', () => {
    draft('r-1', [{ id: 'a', question: 'A?' }], { typed: { a: 'yes' } });
    draft('r-2', [{ id: 'b', question: 'B?' }], { typed: { b: 'no' } });

    withdrawnQuestionStore.syncFromMessages(THREAD, [
      withdrawnRow('r-1', 'Already verified'),
      { role: 'ask_user', content: { requestId: 'r-2', status: 'answered', answers: { b: 'other' } } },
    ]);

    expect(withdrawnQuestionStore.list(THREAD)).toMatchObject([
      { persistId: 'row-r-1', request: { requestId: 'r-1', withdrawalReason: 'Already verified' } },
    ]);
  });

  it('completes a kept question from history without replacing the edited text', () => {
    draft('r-1', [{ id: 'a', question: 'A?' }], { typed: { a: 'yes' } });
    withdrawnQuestionStore.retain(THREAD, 'r-1', '');
    withdrawnQuestionStore.setText(THREAD, 'r-1', 'a', 'yes, edited');

    withdrawnQuestionStore.syncFromMessages(THREAD, [withdrawnRow('r-1', 'Reason')]);

    expect(withdrawnQuestionStore.list(THREAD)).toMatchObject([
      { persistId: 'row-r-1', request: { withdrawalReason: 'Reason' } },
    ]);
    expect(withdrawnQuestionStore.getTexts(THREAD, 'r-1')).toEqual({ a: 'yes, edited' });
  });

  it('stays gone after it is discarded, even when history still lists it', () => {
    draft('r-1', [{ id: 'a', question: 'A?' }], { typed: { a: 'yes' } });
    withdrawnQuestionStore.retain(THREAD, 'r-1', 'x');
    withdrawnQuestionStore.release(THREAD, 'r-1');

    withdrawnQuestionStore.syncFromMessages(THREAD, [withdrawnRow('r-1', 'x')]);

    expect(withdrawnQuestionStore.hasAny()).toBe(false);
  });

  it('separates tasks and forgets everything on an account switch', () => {
    const listener = vi.fn();
    const unsubscribe = withdrawnQuestionStore.subscribe(listener);
    draft('r-1', [{ id: 'a', question: 'A?' }], { typed: { a: 'one' } });
    draft('r-1', [{ id: 'a', question: 'A?' }], { typed: { a: 'two' } }, { threadId: 'dev-1::s-2' });
    withdrawnQuestionStore.retain(THREAD, 'r-1', 'x');
    withdrawnQuestionStore.retain('dev-1::s-2', 'r-1', 'x');
    withdrawnQuestionStore.releaseThread(THREAD);
    expect(withdrawnQuestionStore.list(THREAD)).toHaveLength(0);
    expect(withdrawnQuestionStore.getTexts('dev-1::s-2', 'r-1')).toEqual({ a: 'two' });

    withdrawnQuestionStore.clear();

    expect(withdrawnQuestionStore.hasAny()).toBe(false);
    expect(withdrawnQuestionStore.getTexts('dev-1::s-2', 'r-1')).toEqual({});
    expect(listener).toHaveBeenCalledTimes(4);
    unsubscribe();
  });
});
