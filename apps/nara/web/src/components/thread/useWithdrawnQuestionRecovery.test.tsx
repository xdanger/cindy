// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api';
import { askUserDraftStore } from '../../interactionQuestionModel';
import { resetThrottledWarningsForTest } from '../../throttledWarning';
import type { PendingInteractionEntry, RawMessage } from '../../types';
import { withdrawnQuestionStore } from '../../withdrawnQuestionStore';
import { useWithdrawnQuestionRecovery } from './useWithdrawnQuestionRecovery';

const THREAD = 'dev-1::s-1';
const NONE: PendingInteractionEntry[] = [];
const withdrawnRow: RawMessage = {
  role: 'ask_user',
  clientId: 'row-1',
  content: { requestId: 'q-1', status: 'cancelled', withdrawalReason: 'Found it' },
};

describe('useWithdrawnQuestionRecovery', () => {
  let root: Root;

  function Probe({ scope, online = true, messages }: { scope: string; online?: boolean; messages: RawMessage[] }) {
    useWithdrawnQuestionRecovery({
      accountScope: scope,
      threadId: THREAD,
      online,
      ready: true,
      messages,
      pendingInteractions: NONE,
    });
    return null;
  }

  const render = (scope: string, online = true) =>
    act(async () => root.render(<Probe scope={scope} online={online} messages={[]} />));

  const startDraft = () =>
    askUserDraftStore.set(
      THREAD,
      'q-1',
      { currentIndex: 0, selectedOptions: {}, customTexts: { 'q-1': 'CSV' }, skippedKeys: [] },
      {
        persistId: 'row-1',
        request: { kind: 'ask_user_question', requestId: 'q-1', questions: [{ id: 'q-1', question: 'Format?' }] },
      },
    );

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    resetThrottledWarningsForTest();
    root = createRoot(document.createElement('div'));
    startDraft();
  });

  afterEach(() => {
    act(() => root.unmount());
    askUserDraftStore.clear();
    withdrawnQuestionStore.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('retries a failed lookup without waiting for a disconnect, and records it safely', async () => {
    const lookup = vi
      .spyOn(api, 'getMessagesAroundClientId')
      .mockRejectedValueOnce(new Error('timed out near CSV'))
      .mockResolvedValue([withdrawnRow]);
    await render('a');
    await render('a');
    expect(lookup).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(withdrawnQuestionStore.getTexts(THREAD, 'q-1')).toEqual({ 'q-1': 'CSV' });
    expect(vi.mocked(console.warn).mock.calls).toEqual([
      ['[nara-question] request failed', { op: 'question_draft_recovery', stage: 'history', code: 'SYNC_TIMEOUT' }],
    ]);
  });

  it('gives up after three failures until the computer reconnects', async () => {
    const lookup = vi.spyOn(api, 'getMessagesAroundClientId').mockRejectedValue(new Error('timeout'));
    await render('a');
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    await render('a');
    expect(lookup).toHaveBeenCalledTimes(3);
    await render('a', false);
    await render('a');
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  it('drops an answer that arrives after the account changed', async () => {
    let finish: (rows: RawMessage[]) => void = () => {};
    vi.spyOn(api, 'getMessagesAroundClientId')
      .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
      .mockResolvedValue([]);
    await render('a');
    askUserDraftStore.clear();
    await render('b');
    startDraft();
    await act(async () => finish([withdrawnRow]));
    expect(withdrawnQuestionStore.list(THREAD)).toHaveLength(0);
    expect(askUserDraftStore.startedRequestIds(THREAD)).toEqual(['q-1']);
  });
});
